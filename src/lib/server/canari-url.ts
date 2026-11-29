/**
 * Where Canari lives, in ONE place: the profile proxy (`/api/canari/[id]`), the "Profile" links
 * the layout hands the client, and the content security policy (`csp.config.ts`, which reads this
 * file at build time) all name the same base, so the origin the images come from and the origin
 * the policy allows cannot drift apart. No import: `vite.config.ts` loads it before the app exists.
 */

/** The production Canari, used when `CANARI_API_URL` is unset or empty. */
export const CANARI_DEFAULT_URL = 'https://canari.emse.fr';

/** The configured Canari base URL, without a trailing slash. */
export function canariBaseUrl(env: Record<string, string | undefined> = process.env): string {
  return (env.CANARI_API_URL || CANARI_DEFAULT_URL).replace(/\/+$/, '');
}

/**
 * The origin (scheme + host + port) of the configured Canari: what a CSP source expression names.
 * An unparsable value falls back to the default origin rather than writing a broken policy.
 */
export function canariOrigin(env: Record<string, string | undefined> = process.env): string {
  try {
    return new URL(canariBaseUrl(env)).origin;
  } catch {
    return new URL(CANARI_DEFAULT_URL).origin;
  }
}
