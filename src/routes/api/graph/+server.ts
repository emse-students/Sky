import { exportGraphData } from '#lib/server/database.js';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = () => {
  try {
    const data = exportGraphData();
    return Response.json(data);
  } catch (error) {
    // The cause stays in the server log; the client gets no internal message (paths, SQL).
    console.error('Error fetching graph data:', error);
    return Response.json({ error: 'Failed to load graph data' }, { status: 500 });
  }
};
