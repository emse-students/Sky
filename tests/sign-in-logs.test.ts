// @vitest-environment node
/**
 * No sign-in log line carries a full subject, a name, a promo or a formation. The whole flow runs
 * (token exchange, ID token verification, userinfo, callback) against a fake provider on a loopback
 * port; the database and the session are mocked at the module boundary.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

const mocks = vi.hoisted(() => ({
  admitted: true,
  resolution: { kind: 'linked', personId: 'prenom.nom', created: false } as unknown,
}));
vi.mock('#lib/server/database.js', () => ({
  resolveLogin: () => mocks.resolution,
  createPendingLink: () => 'pending-token',
  deleteExpiredSessions: () => {},
  deleteExpiredPendingLinks: () => {},
  getPersonRoleByAuthSub: () => 'user',
  recalculatePositions: async () => {},
}));
vi.mock('#lib/server/session.js', () => ({ openSignedInSession: () => {} }));
vi.mock('#lib/server/admission.js', () => ({
  admits: () => mocks.admitted,
  roleAtSignIn: () => 'user',
}));

import { GET as callback } from '../src/routes/auth/callback/+server';
import { ficheRef, subRef } from '#lib/server/log-ref.js';
import { LOG_LEVELS, leaks, logLine } from './helpers/log-capture';

const SUB = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
const PERSONAL = [SUB.slice(0, 9), 'Zorglub', 'Quentine', 'prenom.nom', '2031', 'Secretformation'];

let server: Server;
let origin: string;
let signingKey: CryptoKey;
let publicJwk: JWK;
let idToken = '';
let userinfoStatus = 200;
let tokenStatus = 200;
const lines: string[] = [];

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k', use: 'sig' };
  const claims = {
    sub: SUB,
    firstName: 'Quentine',
    lastName: 'Zorglub',
    promo: 2031,
    formation: 'Secretformation',
  };
  server = createServer((req, res) => {
    const reply = (body: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    if (req.url === '/application/o/sky/.well-known/openid-configuration') {
      reply({ issuer: `${origin}/application/o/sky/`, jwks_uri: `${origin}/jwks` });
    } else if (req.url === '/jwks') {
      reply({ keys: [publicJwk] });
    } else if (req.url === '/application/o/token/' && tokenStatus !== 200) {
      res.statusCode = tokenStatus;
      reply({ error: 'invalid_grant', error_description: claims });
    } else if (req.url === '/application/o/token/') {
      reply({ access_token: 'at', id_token: idToken, token_type: 'Bearer', expires_in: 60 });
    } else {
      res.statusCode = userinfoStatus;
      // A refusal body that quotes the person: none of it may reach a log.
      reply(
        userinfoStatus === 200 ? claims : { error: 'invalid_token', error_description: claims }
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv('MICONNECT_BASE_URL', origin);
  vi.stubEnv('MICONNECT_CLIENT_ID', 'client');
  vi.stubEnv('MICONNECT_CLIENT_SECRET', 'secret');
  for (const level of LOG_LEVELS) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(logLine(args));
    });
  }
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

afterEach(() => {
  lines.length = 0;
  mocks.admitted = true;
  mocks.resolution = { kind: 'linked', personId: 'prenom.nom', created: false };
  userinfoStatus = 200;
  tokenStatus = 200;
});

/** Runs the callback and returns what it logged, asserting none of it is personal. */
async function signInLines(): Promise<string> {
  idToken = await new SignJWT({ nonce: 'n' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k' })
    .setIssuer(`${origin}/application/o/sky/`)
    .setAudience('client')
    .setSubject(SUB)
    .setIssuedAt()
    .setExpirationTime('1m')
    .sign(signingKey);
  const cookies = new Map([
    ['__oidc_state', 'st'],
    ['__oidc_nonce', 'n'],
  ]);
  await expect(
    callback({
      cookies: {
        get: (k: string) => cookies.get(k),
        set: () => {},
        delete: () => {},
      },
      url: new URL('https://sky.example/auth/callback?code=c&state=st'),
    } as never)
  ).rejects.toBeDefined();
  expect(leaks(lines, PERSONAL)).toEqual([]);
  return lines.join('\n');
}

describe('the sign-in log lines', () => {
  it('names an opened session by the subject prefix and the role', async () => {
    expect(await signInLines()).toContain(`Session opened for sub=${SUB.slice(0, 8)} (role=user)`);
  });

  it('keeps a refusal and a link choice anonymous', async () => {
    mocks.admitted = false;
    expect(await signInLines()).toContain('Access denied (non-ICM)');

    lines.length = 0;
    mocks.admitted = true;
    mocks.resolution = { kind: 'choice', candidates: [{ id: 'prenom.nom' }] };
    expect(await signInLines()).toContain('-> /auth/link');
  });

  it('says which step failed without the refusal body', async () => {
    userinfoStatus = 401;
    expect(await signInLines()).toContain('userinfo fetch failed: status=401 error=invalid_token');
  });

  it('says the token exchange was refused without the refusal body', async () => {
    tokenStatus = 400;
    expect(await signInLines()).toContain('Code exchange failed: status=400 error=invalid_grant');
  });

  it('catches a subject logged inside an object', () => {
    console.log({ claims: { sub: SUB } });
    expect(leaks(lines, PERSONAL)).toEqual([SUB.slice(0, 9)]);
  });

  it('never prints a subject that is not opaque', () => {
    expect(subRef('quentine.zorglub@example.org')).toBe('named');
    expect(subRef(SUB)).toBe(SUB.slice(0, 8));
  });

  it('never prints a fiche id built from a name', () => {
    expect(ficheRef('prenom.nom.2031')).toBe('named');
    expect(ficheRef(SUB)).toBe(SUB.slice(0, 8));
  });
});
