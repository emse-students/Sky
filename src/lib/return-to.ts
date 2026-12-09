/**
 * Where a sign-in sends the browser back to (client-safe: no server import).
 *
 * The step-up sends a handoff session through MiConnect and the user must land where they were,
 * not on `/`. The destination travels as a path, and the one place that follows it (the OIDC
 * callback) validates it with `safeReturnTo`, so a crafted `returnTo` cannot make the sign-in an
 * open redirect.
 */

/** Name of the query parameter `/auth/login` reads. */
export const RETURN_TO_PARAM = 'returnTo';
/** Short-lived httpOnly cookie that carries the destination across the MiConnect round trip. */
export const RETURN_TO_COOKIE = '__login_return_to';
/** What a missing or refused destination falls back to. */
export const DEFAULT_RETURN_TO = '/';

/**
 * Whether `dest` is a path on this origin: one leading slash, never two (`//host` is another
 * origin), no backslash (which a browser reads as a slash), no control character. The ONE
 * implementation: the handoff `dest` check delegates here.
 */
export function isSafeLocalPath(dest: string): boolean {
  return (
    dest.startsWith('/') &&
    !dest.startsWith('//') &&
    !dest.includes('\\') &&
    ![...dest].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  );
}

/**
 * A destination that may be followed after sign-in, else `/`. Beyond `isSafeLocalPath`, the
 * sign-in's own routes are refused: returning to `/auth/...` could loop through the login again.
 */
export function safeReturnTo(raw: string | null | undefined): string {
  if (!raw || !isSafeLocalPath(raw)) {
    if (raw) console.warn('[RETURN-TO] refused a destination that is not a local path');
    return DEFAULT_RETURN_TO;
  }
  if (raw === '/auth' || raw.startsWith('/auth/') || raw.startsWith('/auth?')) {
    console.warn('[RETURN-TO] refused a destination inside the sign-in routes');
    return DEFAULT_RETURN_TO;
  }
  return raw;
}

/** The sign-in URL that comes back to `returnTo` (a refused or root destination adds nothing). */
export function loginUrlReturningTo(
  loginPath: string,
  returnTo: string | null | undefined
): string {
  const dest = safeReturnTo(returnTo);
  if (dest === DEFAULT_RETURN_TO) return loginPath;
  return `${loginPath}?${RETURN_TO_PARAM}=${encodeURIComponent(dest)}`;
}

/** The current page as a destination: path and query of a `Location`-like value. */
export function currentPath(loc: { pathname: string; search: string }): string {
  return `${loc.pathname}${loc.search}`;
}
