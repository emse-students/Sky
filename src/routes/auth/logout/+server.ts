import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { deleteSession } from '#lib/server/database.js';
import { SESSION_COOKIE_NAME, clearSessionCookie } from '#lib/server/session.js';

/**
 * Ends the session: deletes the `sessions` row and the cookie, then redirects
 * home. POST only: a GET would let any other site end a visitor's session with an image or a link
 * (SvelteKit's origin check covers form posts, and `sameSite=lax` keeps the cookie off cross-site
 * ones). A GET therefore answers 405.
 */
function handleLogout(cookies: import('@sveltejs/kit').Cookies): never {
  const token = cookies.get(SESSION_COOKIE_NAME);
  if (token) {
    deleteSession(token);
  }
  clearSessionCookie(cookies);
  throw redirect(302, '/');
}

export const POST: RequestHandler = ({ cookies }) => handleLogout(cookies);
