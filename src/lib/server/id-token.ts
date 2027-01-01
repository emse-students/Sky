/**
 * Verification of the MiConnect (Authentik) ID token: signature against the provider's published
 * keys, issuer, audience, expiry and this flow's nonce. Decoding a token without this says nothing
 * about who wrote it. The same shape as MiGallery's `id-token.ts`.
 *
 * The keys come from the discovery document of the CONFIGURED issuer, whose own `issuer` must be
 * that same one (a document naming another provider is refused). `RS256` only: the provider signs
 * with it, and a list of one leaves no algorithm for a forger to choose.
 */
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { OUTBOUND_BUDGET_MS } from './outbound';

const ID_TOKEN_ALGORITHMS = ['RS256'];

/** How far this server's clock and MiConnect's may disagree on `exp`. */
const CLOCK_TOLERANCE = '60s';

interface Provider {
  issuer: string;
  keys: ReturnType<typeof createRemoteJWKSet>;
}

/** Read once per issuer (the key set caches and refreshes its keys); a failed read is not kept. */
const providers = new Map<string, Provider>();

const withoutSlash = (url: string): string => url.replace(/\/+$/, '');

async function loadProvider(configuredIssuer: string): Promise<Provider> {
  const wanted = withoutSlash(configuredIssuer);
  const cached = providers.get(wanted);
  if (cached) {
    return cached;
  }

  const url = `${wanted}/.well-known/openid-configuration`;
  console.debug(`[OIDC] Reading the discovery document ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(OUTBOUND_BUDGET_MS) });
  if (!response.ok) {
    throw new Error(`discovery answered ${response.status}`);
  }
  const document = (await response.json()) as { issuer?: unknown; jwks_uri?: unknown };
  if (typeof document.issuer !== 'string' || withoutSlash(document.issuer) !== wanted) {
    throw new Error(`discovery names issuer ${String(document.issuer)}, configured is ${wanted}`);
  }
  if (typeof document.jwks_uri !== 'string') {
    throw new Error('discovery names no jwks_uri');
  }

  const provider: Provider = {
    issuer: document.issuer,
    keys: createRemoteJWKSet(new URL(document.jwks_uri), {
      timeoutDuration: OUTBOUND_BUDGET_MS,
    }),
  };
  providers.set(wanted, provider);
  return provider;
}

/**
 * The claims of `idToken` when it is signed by the configured provider, addressed to this client
 * and carries `nonce`, else null (the refusal is logged). An unreachable provider refuses too:
 * there is no unverified path.
 */
export async function verifyIdToken(
  idToken: string,
  expected: { issuer: string; clientId: string; nonce: string }
): Promise<JWTPayload | null> {
  try {
    if (!expected.issuer || !expected.clientId || !expected.nonce) {
      throw new Error('the issuer, the client id or the flow nonce is missing');
    }
    const { issuer, keys } = await loadProvider(expected.issuer);
    const { payload } = await jwtVerify(idToken, keys, {
      algorithms: ID_TOKEN_ALGORITHMS,
      issuer,
      audience: expected.clientId,
      clockTolerance: CLOCK_TOLERANCE,
      requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
    });
    if (payload.nonce !== expected.nonce) {
      throw new Error('the nonce is not the one of this flow');
    }
    return payload;
  } catch (e) {
    console.error(
      `[OIDC] ID token REFUSED, sign-in aborted: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`
    );
    return null;
  }
}
