import type { RequestHandler } from './$types';
import { getAdminCounts } from '#lib/server/database.js';
import { requireAdmin } from '#lib/server/guards.js';

/** The dashboard counters (people, godparent links): two COUNTs, no rows shipped. */
export const GET: RequestHandler = ({ locals }) => {
  requireAdmin(locals);
  return Response.json(getAdminCounts());
};
