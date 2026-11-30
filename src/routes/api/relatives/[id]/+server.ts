import type { RequestHandler } from './$types';
import {
  isSameFamily,
  updatePlaceholderIdentity,
  deletePlaceholderPerson,
  countPersonRelations,
  recalculatePositions,
} from '#lib/server/database.js';
import { isValidPromo, MIN_PROMO } from '#lib/server/promo.js';
import { m } from '#lib/paraglide/messages.js';
import { isValidName, MAX_NAME_LENGTH, readJsonObject } from '#lib/server/request-body.js';

/**
 * Edit or delete a placeholder relative (a parrain/fillot not yet linked to a
 * real account). Allowed for an admin, or for the signed-in user when the target
 * belongs to their own parrainage family (same connected component) - so a user
 * can fix a mistyped name or remove a wrong star anywhere in their tree. Real
 * accounts are protected by the DB layer (identity owned by MiConnect).
 */
function canManage(locals: App.Locals, id: string): boolean {
  const user = locals.user;
  if (!user) {
    return false;
  }
  if (user.role === 'admin') {
    return true;
  }
  return !!user.id && isSameFamily(user.id, id);
}

/** Coerce a JSON promo value to a positive integer, or null. */
function parseLevel(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

export const PUT: RequestHandler = async ({ params, request, locals }) => {
  if (!canManage(locals, params.id)) {
    return Response.json({ error: m.api_unauthorized() }, { status: 403 });
  }
  const data = await readJsonObject(request);
  if (!data) {
    return Response.json({ error: m.api_invalid_body() }, { status: 400 });
  }
  const level = parseLevel(data.level);
  if (!isValidName(data.prenom) || !isValidName(data.nom) || level === null) {
    const tooLong = [data.prenom, data.nom].some(
      (v) => typeof v === 'string' && v.length > MAX_NAME_LENGTH
    );
    if (tooLong) {
      return Response.json(
        { error: m.api_name_too_long({ max: MAX_NAME_LENGTH }) },
        { status: 400 }
      );
    }
    return Response.json({ error: m.modal_required_fields() }, { status: 400 });
  }
  // Reject typos: no promotion predates the school's founding year.
  if (!isValidPromo(level)) {
    return Response.json({ error: m.api_promo_invalid({ min: MIN_PROMO }) }, { status: 400 });
  }
  const ok = updatePlaceholderIdentity(params.id, data.prenom, data.nom, level);
  if (!ok) {
    return Response.json({ error: m.api_fiche_not_found_or_linked() }, { status: 409 });
  }
  return Response.json({ success: true });
};

export const DELETE: RequestHandler = ({ params, locals }) => {
  // Allow deleting an orphan placeholder (no relation at all, so unowned) by any
  // signed-in user: this is the "unlink -> the star is now dangling" cleanup.
  const orphan = !!locals.user && countPersonRelations(params.id) === 0;
  if (!canManage(locals, params.id) && !orphan) {
    return Response.json({ error: m.api_unauthorized() }, { status: 403 });
  }
  const ok = deletePlaceholderPerson(params.id);
  if (!ok) {
    return Response.json({ error: m.api_fiche_not_found_or_linked() }, { status: 409 });
  }
  recalculatePositions().catch((e) => console.error('Recalc failed', e));
  return Response.json({ success: true });
};
