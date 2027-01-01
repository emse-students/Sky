/**
 * Authentik (miconnect) OIDC flow for Sky.
 *
 * Ported from MiGallery's equivalent module: same Authentik instance, same
 * claims (`sub, given_name/family_name, promo, formation`). This module
 * is deliberately database-free: it returns a raw identity (`OidcClaims`) that
 * the callback links to a `people` record via the quasi-unique key (last name,
 * first name, class). The profile picture comes from the MiGallery API
 * (`/api/avatar/{sub}`), not from the `picture` claim (unused).
 */

import { formatFirstName, formatLastName } from '#lib/utils/format.js';
import { verifyIdToken } from './id-token';
import { errorDetail, errorLabel, subRef } from './log-ref';
import { OUTBOUND_BUDGET_MS } from './outbound';

/** Response of Authentik's /token/ endpoint. */
interface OidcToken {
  access_token: string;
  id_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
}

/**
 * Raw profile returned by /userinfo/ (arbitrary claims included). This miconnect
 * instance exposes first/last name in custom claims `firstName`/`lastName`
 * (camelCase, as Canari reads them); the standard `given_name`/`family_name` are
 * only a fallback (and may hold the full name on some accounts).
 */
interface OidcProfile {
  sub?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
  given_name?: string;
  family_name?: string;
  promo?: string | number;
  formation?: string;
  [key: string]: unknown;
}

/**
 * Identity resolved from the SSO, ready to be linked to a `people` record.
 * `promo` maps to the `level` column.
 */
export interface OidcClaims {
  sub: string;
  firstName: string;
  lastName: string;
  promo: number | null;
  formation: string | null;
}

/**
 * Authentik base without trailing slash (e.g. https://miconnect.emse.fr). As
 * in Canari, endpoints live at a global path `/application/o/<endpoint>/`: the
 * app slug only appears in the token issuer, not in the endpoint URLs (a slugged
 * path `/o/<slug>/authorize/` returns 404 under Authentik).
 */
function getBaseUrl(): string {
  return (process.env.MICONNECT_BASE_URL || '').trim().replace(/\/+$/, '');
}

/** The Authentik application slug: it names the token issuer and its discovery document. */
const APP_SLUG = 'sky';

function getIssuerURL(): string {
  return `${getBaseUrl()}/application/o/${APP_SLUG}/`;
}

/**
 * Origin of the configured identity provider. SvelteKit 3 refuses a redirect to another origin
 * unless it is allowlisted, and the allowlist must come from CONFIGURATION: deriving it from the
 * URL being checked would allow anything. Throws on a missing or malformed `MICONNECT_BASE_URL`.
 */
export function getIssuerOrigin(): string {
  return new URL(getBaseUrl()).origin;
}

function trimmedOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Converts a class value (string or number) to an integer, else null. */
function parsePromo(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = parseInt(value, 10);
    return Number.isNaN(n) ? null : n;
  }
  return null;
}

/** The OAuth `error` code of a refusal, the only part of its body a log may carry. */
async function oauthError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === 'string' && /^[a-z_]{1,64}$/.test(body.error)
      ? body.error
      : 'none';
  } catch (e) {
    console.debug(`[OIDC] The refusal body is not JSON: ${errorLabel(e)}`);
    return 'none';
  }
}

/** Exchanges the authorization code for tokens. */
async function exchangeCodeForTokens(code: string, redirectUri: string): Promise<OidcToken | null> {
  try {
    const response = await fetch(`${getBaseUrl()}/application/o/token/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: process.env.MICONNECT_CLIENT_ID || '',
        client_secret: process.env.MICONNECT_CLIENT_SECRET || '',
        redirect_uri: redirectUri,
      }).toString(),
      // A login that hangs is worse than a login that fails: the caller below turns a null into a
      // redirect back to the start, which a user can act on. An open socket, they cannot.
      signal: AbortSignal.timeout(OUTBOUND_BUDGET_MS),
    });

    if (!response.ok) {
      console.error(
        `[OIDC] Code exchange failed: status=${response.status} error=${await oauthError(response)}`
      );
      return null;
    }
    return (await response.json()) as OidcToken;
  } catch (e) {
    console.error(`[OIDC] Error during code exchange: ${errorDetail(e)}`);
    return null;
  }
}

/** Fetches the user profile via /userinfo/. */
async function fetchUserProfile(accessToken: string): Promise<OidcProfile | null> {
  try {
    const response = await fetch(`${getBaseUrl()}/application/o/userinfo/`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(OUTBOUND_BUDGET_MS),
    });
    if (!response.ok) {
      console.error(
        `[OIDC] userinfo fetch failed: status=${response.status} error=${await oauthError(response)}`
      );
      return null;
    }
    return (await response.json()) as OidcProfile;
  } catch (e) {
    console.error(`[OIDC] Profile fetch failed: ${errorDetail(e)}`);
    return null;
  }
}

/** Builds the Authentik authorization URL (start of the flow). */
export function generateAuthorizationUrl(
  redirectUri: string,
  state: string,
  nonce: string
): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.MICONNECT_CLIENT_ID || '',
    redirect_uri: redirectUri,
    scope: 'openid profile promo name formation',
    state,
    nonce,
  });
  return `${getBaseUrl()}/application/o/authorize/?${params.toString()}`;
}

/**
 * Runs the OIDC flow: code -> tokens -> ID token verification -> profile. Returns the resolved
 * identity (claims). `expectedNonce` is the nonce this browser's flow sent. Class/formation are read
 * from the userinfo profile, completed if needed from the id_token claims. Returns null if any step
 * fails.
 */
export async function completeOIDCFlow(
  code: string,
  redirectUri: string,
  expectedNonce: string
): Promise<OidcClaims | null> {
  const tokens = await exchangeCodeForTokens(code, redirectUri);
  if (!tokens) {
    console.error('[OIDC] Flow aborted at code exchange');
    return null;
  }

  const idClaims = await verifyIdToken(tokens.id_token, {
    issuer: getIssuerURL(),
    clientId: process.env.MICONNECT_CLIENT_ID || '',
    nonce: expectedNonce,
  });
  if (!idClaims) {
    return null;
  }

  const profile = await fetchUserProfile(tokens.access_token);
  if (!profile) {
    console.error('[OIDC] Flow aborted at profile fetch');
    return null;
  }

  const sub = trimmedOrNull(profile.sub);
  if (!sub) {
    console.error('[OIDC] No sub claim in the profile');
    return null;
  }

  // userinfo must describe the subject of the VERIFIED token (OIDC Core 5.3.2). Neither is logged.
  if (profile.sub !== idClaims.sub) {
    console.error('[OIDC] userinfo REFUSED, sign-in aborted: its sub is not the ID token one');
    return null;
  }

  // Some claims (promo/formation) may live only in the id_token (verified above).
  // This instance provides firstName/lastName (camelCase); given_name/family_name
  // as a fallback (may hold the full name -> avoid when possible). If either is
  // missing, derive from the `name` claim (full name) so a raw id is never shown
  // in place of the name (cf. getPersonName).
  let firstName = trimmedOrNull(profile.firstName) ?? trimmedOrNull(profile.given_name);
  let lastName = trimmedOrNull(profile.lastName) ?? trimmedOrNull(profile.family_name);
  if (!firstName || !lastName) {
    const full =
      trimmedOrNull(profile.name) ??
      trimmedOrNull(idClaims.name) ??
      trimmedOrNull(profile.given_name);
    const parts = full ? full.split(/\s+/) : [];
    if (parts.length > 0) {
      firstName = firstName ?? parts[0];
      lastName = lastName ?? (parts.length > 1 ? parts.slice(1).join(' ') : '');
    }
  }
  // Canonical "NOM Prenom" display format stored in the database (MiConnect is
  // source of truth on every login), for consistent casing in admin and the tree.
  firstName = formatFirstName(firstName ?? '');
  lastName = formatLastName(lastName ?? '');
  const promo = parsePromo(profile.promo ?? idClaims.promo);
  const formation = trimmedOrNull(profile.formation) ?? trimmedOrNull(idClaims.formation);

  console.debug(`[OIDC] Profile resolved: sub=${subRef(sub)}`);

  return {
    sub,
    firstName,
    lastName,
    promo,
    formation,
  };
}
