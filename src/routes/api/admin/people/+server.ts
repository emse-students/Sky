import type { RequestHandler } from './$types';
import {
  getDatabase,
  recalculatePositions,
  listPeopleAdmin,
  InvalidCursorError,
} from '#lib/server/database.js';
import { isValidPromo, MIN_PROMO } from '#lib/server/promo.js';
import { formatFirstName, formatLastName } from '#lib/utils/format.js';
import { requireAdmin } from '#lib/server/guards.js';
import { m } from '#lib/paraglide/messages.js';

/**
 * One keyset page of the enriched list (role, account link status) for administration.
 * Query: `q` (search), `limit` (default 100, max 500), `after` (the previous page's `nextCursor`).
 * Answer: `{ people, total, matched, nextCursor }`.
 */
export const GET: RequestHandler = ({ locals, url }) => {
  requireAdmin(locals);
  const limitParam = url.searchParams.get('limit');
  try {
    return Response.json(
      listPeopleAdmin({
        search: url.searchParams.get('q') ?? '',
        limit: limitParam === null ? undefined : Number(limitParam),
        after: url.searchParams.get('after'),
      })
    );
  } catch (error) {
    if (error instanceof InvalidCursorError) {
      return Response.json({ error: 'invalid cursor' }, { status: 400 });
    }
    throw error;
  }
};

export const POST: RequestHandler = async ({ request, locals }) => {
  const user = locals.user;
  if (!user || user.role !== 'admin') {
    return Response.json({ error: 'Unauthorized' }, { status: 403 });
  }

  const data = (await request.json()) as {
    id: string;
    prenom: string;
    nom: string;
    level: number | null;
  };

  try {
    const db = getDatabase();

    // Check if ID already exists
    const existing = db.prepare('SELECT id FROM people WHERE id = ?').get(data.id);
    if (existing) {
      return Response.json({ error: 'ID already exists' }, { status: 400 });
    }

    // Enforce the display convention: "NOM" uppercase, "Prenom" capitalized.
    const prenom = formatFirstName(data.prenom);
    const nom = formatLastName(data.nom);

    // Last name, first name and class are mandatory when creating a star.
    if (!prenom || !nom || data.level === null || data.level === undefined) {
      return Response.json({ error: m.modal_required_fields() }, { status: 400 });
    }
    // Reject typos: no promotion predates the school's founding year.
    if (!isValidPromo(data.level)) {
      return Response.json({ error: m.api_promo_invalid({ min: MIN_PROMO }) }, { status: 400 });
    }

    // Insert person
    const insertStmt = db.prepare(`
			INSERT INTO people (id, first_name, last_name, level)
			VALUES (?, ?, ?, ?)
		`);

    insertStmt.run(data.id, prenom, nom, data.level);

    recalculatePositions().catch(console.error);

    return Response.json({ success: true, id: data.id });
  } catch (error) {
    console.error('Create person error:', error);
    return Response.json({ error: 'Failed to create person' }, { status: 500 });
  }
};
