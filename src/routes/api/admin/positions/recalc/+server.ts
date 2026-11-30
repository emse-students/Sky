import type { RequestHandler } from './$types';
import { recalculatePositions } from '#lib/server/database.js';
import { m } from '#lib/paraglide/messages.js';

/**
 * Admin-triggered positions recompute. Runs the layout synchronously and returns
 * its outcome (positioned/total counts or the failure detail) so the admin can
 * SEE whether it worked, instead of the fire-and-forget path that used to fail
 * silently. Also usable as a manual "fix the map" button.
 */
export const POST: RequestHandler = async ({ locals }) => {
  if (locals.user?.role !== 'admin') {
    return Response.json({ error: m.api_admin_only() }, { status: 403 });
  }
  try {
    const status = await recalculatePositions();
    return Response.json({ success: true, ...status });
  } catch (error) {
    // The cause stays in the server log; the answer carries no internal message.
    console.error('[Admin] Manual position recompute failed:', error);
    return Response.json({ success: false, error: 'Positions recompute failed' }, { status: 500 });
  }
};
