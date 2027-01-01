import { error, redirect, isRedirect, isHttpError } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { completeOIDCFlow } from '#lib/server/oidc.js';
import {
  resolveLogin,
  createPendingLink,
  deleteExpiredSessions,
  deleteExpiredPendingLinks,
  getPersonRoleByAuthSub,
  recalculatePositions,
  type OidcIdentity,
} from '#lib/server/database.js';
import { openSignedInSession } from '#lib/server/session.js';
import { subRef } from '#lib/server/log-ref.js';
import { admits, roleAtSignIn } from '#lib/server/admission.js';
import { PENDING_COOKIE_NAME } from '#lib/server/link.js';
import { m } from '#lib/paraglide/messages.js';
import { RETURN_TO_COOKIE, safeReturnTo } from '#lib/return-to.js';

const STATE_COOKIE_NAME = '__oidc_state';
const NONCE_COOKIE_NAME = '__oidc_nonce';

/**
 * Authentik return: validates the state, runs the OIDC flow, applies the ICM gate
 * (only ICM and admins get in), links/creates the `people` record, opens a session
 * and sets the cookie. A non-ICM non-admin is redirected to `/unauthorized`
 * without a session.
 */
async function signIn({ cookies, url }: Parameters<RequestHandler>[0]): Promise<never> {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');

  // State and nonce are SINGLE USE: read once and deleted here, before any failure path.
  const expectedState = cookies.get(STATE_COOKIE_NAME);
  const expectedNonce = cookies.get(NONCE_COOKIE_NAME) ?? '';
  cookies.delete(STATE_COOKIE_NAME, { path: '/' });
  cookies.delete(NONCE_COOKIE_NAME, { path: '/' });

  if (!code) {
    console.error('[CALLBACK] Authorization code missing');
    throw error(400, m.api_oidc_code_missing());
  }
  if (!state) {
    console.error('[CALLBACK] State parameter missing');
    throw error(400, m.api_oidc_state_missing());
  }
  if (state !== expectedState) {
    console.error('[CALLBACK] Invalid state');
    throw error(400, m.api_oidc_state_invalid());
  }

  try {
    const callbackUrl = new URL('/auth/callback', url.origin).toString();
    // The nonce the login sent: an ID token issued for another flow is refused.
    const claims = await completeOIDCFlow(code, callbackUrl, expectedNonce);
    if (!claims) {
      console.error('[CALLBACK] OIDC flow failed');
      throw error(500, m.api_auth_failed());
    }

    // Role source of truth: the database. The SKY_ADMIN_SUBS env only bootstraps;
    // an admin promoted in the DB is never demoted at login.
    const role = roleAtSignIn(claims.sub, getPersonRoleByAuthSub(claims.sub));

    // ICM gate (`#lib/server/admission.js`, the one decision the handoff and every request ask too).
    if (!admits(claims.formation, role)) {
      console.warn(`[CALLBACK] Access denied (non-ICM): sub=${subRef(claims.sub)} role=${role}`);
      throw redirect(302, '/unauthorized');
    }

    const identity: OidcIdentity = {
      sub: claims.sub,
      firstName: claims.firstName,
      lastName: claims.lastName,
      level: claims.promo,
      formation: claims.formation,
      role,
    };

    deleteExpiredSessions();
    deleteExpiredPendingLinks();

    const resolution = resolveLogin(identity);
    if (resolution.kind === 'choice') {
      // Several possible records: ask the user to choose.
      const pendingToken = createPendingLink(identity);
      cookies.set(PENDING_COOKIE_NAME, pendingToken, {
        path: '/',
        maxAge: 60 * 15,
        sameSite: 'lax',
        secure: true,
        httpOnly: true,
      });
      console.debug(
        `[CALLBACK] ${resolution.candidates.length} candidates for sub=${subRef(claims.sub)} -> /auth/link`
      );
      throw redirect(302, '/auth/link');
    }

    // A brand-new account fiche has no position yet: recompute so the new star
    // appears on the map. Best-effort (never blocks login); failures are logged
    // and recorded in the positions status.
    if (resolution.created) {
      recalculatePositions().catch((err) =>
        console.error('[CALLBACK] Position recompute failed:', err)
      );
    }

    openSignedInSession(cookies, resolution.personId);
    console.debug(`[CALLBACK] Session opened for sub=${subRef(claims.sub)} (role=${role})`);
    throw redirect(302, safeReturnTo(cookies.get(RETURN_TO_COOKIE)));
  } catch (e) {
    // Redirects (link choice, success, ICM gate) and error() are thrown as
    // SvelteKit objects: rethrow them as-is.
    if (isRedirect(e) || isHttpError(e)) {
      throw e;
    }
    console.error('[CALLBACK] Error during authentication:', e);
    throw error(500, m.api_auth_failed());
  }
}

/**
 * The destination cookie lives for ONE sign-in: it is deleted on every way out of the callback
 * (success, refusal, error) except the hand-over to `/auth/link`, which still needs it and deletes
 * it itself. One place, so no branch can forget.
 */
export const GET: RequestHandler = async (event) => {
  try {
    return await signIn(event);
  } catch (e) {
    const toLink = isRedirect(e) && e.location === '/auth/link';
    if (!toLink) {
      event.cookies.delete(RETURN_TO_COOKIE, { path: '/' });
    }
    throw e;
  }
};
