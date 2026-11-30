import type { RequestHandler } from './$types';
import {
  getDatabase,
  recalculatePositions,
  addParrainage,
  removeRelationshipById,
  getRelationshipById,
  findPeopleByName,
  createPlaceholderAndLink,
  getPersonById,
  getPersonAuthSub,
  countPersonRelations,
  isRelationKind,
  isSameFamily,
  RelationError,
  RelationWarning,
  type RelationKind,
} from '#lib/server/database.js';
import { isValidPromo, isPromoWarningCode, MIN_PROMO } from '#lib/server/promo.js';
import { m } from '#lib/paraglide/messages.js';
import { isValidName, MAX_NAME_LENGTH, readJsonObject } from '#lib/server/request-body.js';

/** Raw list of links (read). */
export const GET: RequestHandler = () => {
  try {
    const db = getDatabase();
    const relationships = db.prepare('SELECT * FROM relationships').all();
    return Response.json(relationships);
  } catch (error) {
    console.error('Error fetching relationships:', error);
    return Response.json({ error: 'Failed to fetch relationships' }, { status: 500 });
  }
};

/** Description of a record to create (an entourage member not yet in the DB). */
interface NewPersonInput {
  firstName?: string;
  lastName?: string;
  level?: number | string | null;
}

/** Expected body for adding an entourage link. */
interface AddRelationBody {
  type?: string;
  role?: 'parrain' | 'fillot';
  targetId?: string;
  newPerson?: NewPersonInput;
  confirmCreate?: boolean;
  /**
   * Soft promo warnings (`PROMO_ORDER`, `PROMO_GAP`) the user has acknowledged after a
   * `{ warning: true, code }` answer. The link is created only if they cover what the server finds.
   */
  confirm?: unknown;
  /** Person at the center of the link (default: the user). Admin required otherwise. */
  centerId?: string;
}

/** Coerce a promo (number | string) to an integer, or null. */
function parseLevel(value: number | string | null | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

/**
 * Add an entourage link for the signed-in user (their node = `me`).
 * `role=parrain` -> the other is my godparent (other -> me); `role=fillot` ->
 * the other is my godchild (me -> other). The other is either an existing record
 * (`targetId`) or a new record (`newPerson`); in the latter case, if namesakes
 * exist and `confirmCreate` is false, the candidates are returned to offer a link
 * rather than a duplicate. The 1/1/3/2 rules and the anti-cycle constraint are hard and
 * enforced by the engine (`addParrainage`); the promo order/gap answer a typed warning (409
 * `{ warning: true, code, error }`) until re-sent with `confirm: [code]`.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
  const user = locals.user;
  if (!user || !user.id) {
    return Response.json({ error: m.api_unauthenticated() }, { status: 401 });
  }

  const raw = await readJsonObject(request);
  if (!raw) {
    return Response.json({ error: m.api_invalid_body() }, { status: 400 });
  }
  const body = raw as AddRelationBody;
  const { type, role = 'fillot', targetId, newPerson, confirmCreate, centerId } = body;
  const acknowledged = Array.isArray(body.confirm) ? body.confirm.filter(isPromoWarningCode) : [];

  if (!isRelationKind(type)) {
    return Response.json({ error: m.api_invalid_relation_type() }, { status: 400 });
  }
  const kind: RelationKind = type;

  // Center of the link: oneself by default. A user may also edit any node of
  // their own parrainage family (same connected component); an admin, anyone.
  if (
    (centerId !== undefined && typeof centerId !== 'string') ||
    (targetId !== undefined && typeof targetId !== 'string')
  ) {
    return Response.json({ error: m.api_invalid_body() }, { status: 400 });
  }
  const center = centerId ?? user.id;
  if (center !== user.id && user.role !== 'admin' && !isSameFamily(user.id, center)) {
    return Response.json({ error: m.api_unauthorized() }, { status: 403 });
  }

  // Validate the new-star input BEFORE any write (promo present & valid, dedup
  // confirmation). These early-return without touching the DB, so a rejected
  // creation never leaves a record behind.
  let creation: { firstName: string; lastName: string; level: number } | null = null;
  if (!targetId) {
    if (!isValidName(newPerson?.firstName) || !isValidName(newPerson?.lastName)) {
      const tooLong =
        (typeof newPerson?.firstName === 'string' &&
          newPerson.firstName.length > MAX_NAME_LENGTH) ||
        (typeof newPerson?.lastName === 'string' && newPerson.lastName.length > MAX_NAME_LENGTH);
      return Response.json(
        {
          error: tooLong
            ? m.api_name_too_long({ max: MAX_NAME_LENGTH })
            : m.api_target_or_new_required(),
        },
        { status: 400 }
      );
    }
    const level = parseLevel(newPerson.level);
    // Promo is mandatory when creating a new star.
    if (level === null) {
      return Response.json({ error: m.api_promo_required() }, { status: 400 });
    }
    // Reject typos: no promotion predates the school's founding year.
    if (!isValidPromo(level)) {
      return Response.json({ error: m.api_promo_invalid({ min: MIN_PROMO }) }, { status: 400 });
    }
    if (!confirmCreate) {
      const candidates = findPeopleByName(newPerson.lastName, newPerson.firstName);
      if (candidates.length > 0) {
        return Response.json({ needsConfirmation: true, candidates }, { status: 409 });
      }
    }
    creation = {
      firstName: newPerson.firstName,
      lastName: newPerson.lastName,
      level,
    };
  }

  // Link the other end. For a brand-new star, creation and linking happen in one
  // transaction (createPlaceholderAndLink): if a relation rule fails, the
  // creation rolls back so no orphan star is left dangling.
  let otherId: string;
  try {
    if (creation) {
      otherId = createPlaceholderAndLink(
        creation.firstName,
        creation.lastName,
        creation.level,
        user.id,
        center,
        role,
        kind,
        acknowledged
      );
    } else {
      // Existing target (creation is null implies targetId is set).
      otherId = targetId as string;
      // parrain = source, fillot = target (relative to the central person).
      const sourceId = role === 'parrain' ? otherId : center;
      const targetUser = role === 'parrain' ? center : otherId;
      addParrainage(sourceId, targetUser, kind, acknowledged);
    }
  } catch (error) {
    if (error instanceof RelationWarning) {
      // Soft rule: nothing was written; the client may re-send with `confirm: [code]`.
      return Response.json(
        { warning: true, error: error.message, code: error.code },
        { status: 409 }
      );
    }
    if (error instanceof RelationError) {
      return Response.json({ error: error.message, code: error.code }, { status: 409 });
    }
    console.error('Error creating relationship:', error);
    return Response.json({ error: m.api_relation_create_failed() }, { status: 500 });
  }

  // Recompute positions in the background (best effort).
  recalculatePositions().catch((err) => console.error('Failed to recalculate positions:', err));

  return Response.json({ success: true, personId: otherId });
};

/**
 * Remove an entourage link. Allowed when either endpoint belongs to the user's
 * own parrainage family (same connected component), or for an admin on any link.
 */
export const DELETE: RequestHandler = async ({ request, locals }) => {
  const user = locals.user;
  if (!user || !user.id) {
    return Response.json({ error: m.api_unauthenticated() }, { status: 401 });
  }

  const body = await readJsonObject(request);
  const relationshipId = body?.relationshipId;
  if (typeof relationshipId !== 'number' || !Number.isInteger(relationshipId) || !relationshipId) {
    return Response.json({ error: m.api_relationship_id_missing() }, { status: 400 });
  }

  const rel = getRelationshipById(relationshipId);
  if (!rel) {
    return Response.json({ error: m.api_relationship_not_found() }, { status: 404 });
  }

  const touchesMyFamily =
    isSameFamily(user.id, rel.source_id) || isSameFamily(user.id, rel.target_id);
  if (!touchesMyFamily && user.role !== 'admin') {
    return Response.json({ error: m.api_unauthorized() }, { status: 403 });
  }

  removeRelationshipById(relationshipId);

  recalculatePositions().catch((err) => console.error('Failed to recalculate positions:', err));

  // If removing this link left a placeholder star with no relations at all, it
  // is likely a mistake (e.g. a mistyped name recreated elsewhere): offer to
  // delete that orphan rather than leave it dangling.
  let orphan: { id: string; prenom: string; nom: string } | null = null;
  for (const endId of [rel.source_id, rel.target_id]) {
    if (getPersonAuthSub(endId) === null && countPersonRelations(endId) === 0) {
      const p = getPersonById(endId);
      if (p) {
        orphan = { id: p.id, prenom: p.prenom, nom: p.nom };
        break;
      }
    }
  }

  return Response.json({ success: true, orphan });
};
