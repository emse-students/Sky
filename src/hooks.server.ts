import { redirect, isRedirect } from '@sveltejs/kit';
import { sequence, type Handle } from '@sveltejs/kit/hooks';
import { leaveInAppBrowserHandler } from '#lib/server/leaveInAppBrowser.js';
import { closeDatabase, getSessionPerson } from '#lib/server/database.js';
import { SESSION_COOKIE_NAME } from '#lib/server/session.js';
import { paraglideMiddleware } from '#lib/paraglide/server.js';
import { m } from '#lib/paraglide/messages.js';
import { isIndexable, NOINDEX_HEADER } from '#lib/seo.js';
import { applySecurityHeaders } from '#lib/server/security-headers.js';
import { admits } from '#lib/server/admission.js';
import { stepUpRequired, stepUpResponse } from '#lib/server/handoff/step-up.js';

/**
 * adapter-bun drains in-flight requests on SIGTERM/SIGINT, emits `sveltekit:shutdown` and then
 * leaves the process to exit by itself - which it only does if nothing else holds the event loop.
 * Exiting here makes the stop deterministic: `docker stop` ends in a clean exit 0 instead of
 * waiting out its grace period for a SIGKILL. The emit happens after the drain, so no request is
 * still using the database being closed.
 */
process.on('sveltekit:shutdown', (reason: string) => {
  console.log('[Shutdown] Drained on', reason, '- closing the database and exiting');
  closeDatabase();
  process.exit(0);
});

/**
 * Binds the request locale (resolved from the cookie / Accept-Language header,
 * falling back to fr) to the server-side async context so that `m.*()` renders
 * in the right language during SSR, and injects it into the <html lang> tag.
 */
// The URL strategy is not used, so the middleware never rewrites the request (`event.request` is
// read-only in SvelteKit 3): only the locale it resolved is taken from it.
const paraglideHandler: Handle = ({ event, resolve }) =>
  paraglideMiddleware(event.request, ({ locale }) => {
    return resolve(event, {
      transformPageChunk: ({ html }) => html.replace('%paraglide.lang%', locale),
    });
  });

/**
 * Routes reachable without a session. `/` (the landing with the Login button) and
 * `/unauthorized` and `/confidentialite` (the privacy notice, which people without an account must be able to read) are public on an EXACT match; the others are prefixes (login
 * flow, health probe, avatar proxy called by <img>). Static files (_app, assets)
 * are served before the hook. Like Canari, the public landing avoids the silent
 * re-login loop after logout (the Authentik SSO session is not killed: one-click
 * reconnect).
 */
const PUBLIC_EXACT = new Set(['/', '/unauthorized', '/confidentialite']);
// `/api/external/` is protected by its own key (SKY_API_KEY), not the ICM
// session: it is consumed by Canari (server to server).
// `/api/csp-report` is where a browser posts a policy violation; a visitor with no session sends
// them too, and it stores nothing.
const PUBLIC_PREFIXES = [
  '/auth/',
  '/api/health',
  '/api/avatar/',
  '/api/external/',
  '/api/csp-report',
  // The Canari sign-in handoff's redemption OPENS a session, so it is reached without one; it
  // applies the ICM gate itself (`#lib/server/admission.js`). Its landing page is under `/auth/`.
  '/api/auth/handoff',
  // Canari's Alumni merge calls it server to server, authenticated by its signed token.
  '/api/internal/alumni-merge',
];

function isPublic(pathname: string): boolean {
  return PUBLIC_EXACT.has(pathname) || PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));
}

/**
 * Resolve the opaque session (cookie -> sessions table -> people record) and
 * populate `event.locals.user`. No redirect here: resolution only.
 */
const sessionHandler: Handle = async ({ event, resolve }) => {
  const token = event.cookies.get(SESSION_COOKIE_NAME);
  const person = token ? getSessionPerson(token) : null;

  if (person) {
    event.locals.user = {
      id: person.id,
      auth_sub: person.auth_sub,
      name: `${person.nom.toUpperCase()} ${person.prenom}`.trim(),
      role: person.role === 'admin' ? 'admin' : 'user',
      formation: person.formation,
      promo: person.level,
      viaHandoff: person.viaHandoff,
    };
  } else {
    event.locals.user = null;
  }
  return resolve(event);
};

/**
 * Tells a search engine that nothing but the home page may be indexed - the login redirect chain and
 * the refusal page included, which a crawler DOES reach. `robots.txt` says the same up front; this is
 * the second voice, for an engine that never fetched the file or already knows a URL.
 */
const robotsHandler: Handle = async ({ event, resolve }) => {
  let response: Response;
  try {
    response = await resolve(event);
  } catch (thrown) {
    // `throw redirect()` in the gate does not come back through `resolve`: it travels up as an
    // exception. Turn it into the response it would have become, so the header reaches it too.
    if (!isRedirect(thrown)) {
      throw thrown;
    }
    response = new Response(null, {
      status: thrown.status,
      headers: { location: thrown.location },
    });
  }
  if (!isIndexable(event.url.pathname)) {
    response.headers.set('X-Robots-Tag', NOINDEX_HEADER);
  }
  // This handler is the outermost one, and a redirect was just made a response: every answer
  // passes here, so this is where the site-wide headers are written.
  applySecurityHeaders(response.headers);
  return response;
};

/**
 * Global gate: all of Sky is reserved for ICM. No session -> redirect to login
 * (or 401 on an API route). Non-ICM, non-admin session -> refusal page (defense
 * in depth: the OIDC callback already gates at login).
 */
const gateHandler: Handle = async ({ event, resolve }) => {
  const { pathname } = event.url;
  if (isPublic(pathname)) {
    return resolve(event);
  }

  const user = event.locals.user;
  if (!user) {
    if (pathname.startsWith('/api/')) {
      return Response.json({ error: m.api_unauthenticated() }, { status: 401 });
    }
    throw redirect(302, '/auth/login');
  }

  if (!admits(user.formation, user.role)) {
    if (pathname.startsWith('/api/')) {
      return Response.json({ error: m.api_icm_only() }, { status: 403 });
    }
    throw redirect(302, '/unauthorized');
  }

  return resolve(event);
};

/**
 * The step-up (`#lib/server/handoff/step-up.js`): a session a Canari handoff opened may browse and
 * may change nothing until the user signs in through MiConnect here. Refused before any handler or
 * form action runs - a hook sees every request whatever its method, so no route can forget it. The
 * mark rides on the session row the session handler already read: it costs no query.
 */
const stepUpHandler: Handle = async ({ event, resolve }) => {
  if (
    stepUpRequired(event.request.method, event.url.pathname, event.locals.user?.viaHandoff === true)
  ) {
    console.info(
      `[STEP-UP] Refused ${event.request.method} ${event.route.id ?? 'unmatched'}: a session opened from Canari needs a MiConnect sign-in to change anything`
    );
    return stepUpResponse(event.request);
  }
  return resolve(event);
};

export const handle = sequence(
  leaveInAppBrowserHandler,
  robotsHandler,
  paraglideHandler,
  sessionHandler,
  stepUpHandler,
  gateHandler
);
