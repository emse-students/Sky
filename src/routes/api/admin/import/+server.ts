import type { RequestHandler } from './$types';
import { recalculatePositions } from '#lib/server/database.js';
import { importDatabaseFile } from '#lib/server/database-import.js';

/**
 * Replaces the whole database with an uploaded file (`importDatabaseFile` says how it is vetted
 * and swapped). A refusal answers 422 with its reason, which the admin screen words.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
  // Check admin authorization
  if (locals.user?.role !== 'admin') {
    return new Response('Unauthorized', { status: 403 });
  }

  try {
    const formData = await request.formData();
    const file = formData.get('database') as File;

    if (!file) {
      return new Response('No file provided', { status: 400 });
    }

    const outcome = await importDatabaseFile(new Uint8Array(await file.arrayBuffer()));
    if (!outcome.imported) {
      return Response.json({ success: false, error: outcome.reason }, { status: 422 });
    }

    // Recompute star positions for the freshly imported graph: without this the
    // positions.json is stale and any person absent from it is invisible on the
    // map. Non-fatal (the client also scatters unpositioned nodes as a safety net).
    try {
      console.debug('Recalculating positions for imported database...');
      await recalculatePositions();
    } catch (positionError) {
      console.error('Position recompute error (non-fatal):', positionError);
    }

    return Response.json({ success: true });
  } catch (error) {
    console.error('Import error:', error);
    return new Response('Import failed', { status: 500 });
  }
};
