import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

/**
 * The 3D sky was a page of its own while it was a prototype; it is now the map's 2D/3D button
 * (owner, 2026-12-08). The old address leads to the map.
 */
export const GET: RequestHandler = () => {
  redirect(308, '/');
};
