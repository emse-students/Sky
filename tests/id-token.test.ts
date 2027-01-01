// @vitest-environment node
/**
 * The ID token is VERIFIED, not decoded: a locally generated RSA key and a fake provider (discovery,
 * JWKS, token and userinfo endpoints) on a loopback port. No network, no real MiConnect.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { exportJWK, generateKeyPair, importJWK, SignJWT, type CryptoKey, type JWK } from 'jose';

import { completeOIDCFlow } from '#lib/server/oidc.js';
import { verifyIdToken } from '#lib/server/id-token.js';

const CLIENT = 'sky-test-client';

let server: Server;
let origin: string;
let issuer: string;
let signingKey: CryptoKey;
let privateJwk: JWK;
let publicJwk: JWK;
let tokenToServe = '';
let userinfoCalls = 0;
let userinfoSub = 'sub-1';

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signingKey = pair.privateKey;
  privateJwk = await exportJWK(pair.privateKey);
  // No `alg` on the published key, so only `algorithms` keeps a PS256 token of this key out.
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'test-key', use: 'sig' };

  server = createServer((req, res) => {
    const reply = (body: unknown) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    };
    if (req.url === '/application/o/sky/.well-known/openid-configuration') {
      reply({ issuer: `${issuer}/`, jwks_uri: `${origin}/jwks` });
    } else if (req.url === '/application/o/impostor/.well-known/openid-configuration') {
      reply({ issuer: `${issuer}/`, jwks_uri: `${origin}/jwks` });
    } else if (req.url === '/jwks') {
      reply({ keys: [publicJwk] });
    } else if (req.url === '/application/o/token/') {
      reply({ access_token: 'at', id_token: tokenToServe, token_type: 'Bearer', expires_in: 60 });
    } else if (req.url === '/application/o/userinfo/') {
      userinfoCalls++;
      reply({ sub: userinfoSub, firstName: 'Ada', lastName: 'Lovelace' });
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  issuer = `${origin}/application/o/sky`;
  vi.stubEnv('MICONNECT_BASE_URL', origin);
  vi.stubEnv('MICONNECT_CLIENT_ID', CLIENT);
  vi.stubEnv('MICONNECT_CLIENT_SECRET', 'secret');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

interface Overrides {
  iss?: string;
  aud?: string;
  nonce?: string;
  exp?: string;
  key?: CryptoKey | Uint8Array;
  alg?: string;
}

function sign(o: Overrides = {}): Promise<string> {
  return new SignJWT({ nonce: o.nonce ?? 'n0nce', formation: 'ICM' })
    .setProtectedHeader({ alg: o.alg ?? 'RS256', kid: 'test-key' })
    .setSubject('sub-1')
    .setIssuer(o.iss ?? `${issuer}/`)
    .setAudience(o.aud ?? CLIENT)
    .setIssuedAt()
    .setExpirationTime(o.exp ?? '5m')
    .sign(o.key ?? signingKey);
}

const check = (
  token: string,
  over: Partial<{ issuer: string; clientId: string; nonce: string }> = {}
) => verifyIdToken(token, { issuer, clientId: CLIENT, nonce: 'n0nce', ...over });

describe('verifyIdToken', () => {
  it('accepts a token the provider signed for this client and flow', async () => {
    expect(await check(await sign())).toMatchObject({ sub: 'sub-1' });
  });

  it('accepts a token expired by less than the clock tolerance', async () => {
    expect(await check(await sign({ exp: '-30s' }))).not.toBeNull();
  });

  it('refuses a signature by another key', async () => {
    const other = await generateKeyPair('RS256');
    expect(await check(await sign({ key: other.privateKey }))).toBeNull();
  });

  it('refuses another issuer, audience or nonce, and an expired token', async () => {
    expect(await check(await sign({ iss: 'https://evil.test/' }))).toBeNull();
    expect(await check(await sign({ aud: 'another-client' }))).toBeNull();
    expect(await check(await sign({ nonce: 'theirs' }))).toBeNull();
    expect(await check(await sign({ exp: '-2m' }))).toBeNull();
    expect(await check(await sign({ nonce: '' }), { nonce: '' })).toBeNull();
  });

  it('refuses every algorithm but RS256: none, HS256, and PS256 of the very same key', async () => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'none' })}.${part({ sub: 'sub-1', iss: `${issuer}/`, aud: CLIENT, nonce: 'n0nce' })}.`;
    expect(await check(unsigned)).toBeNull();
    const secret = new TextEncoder().encode(JSON.stringify(publicJwk));
    expect(await check(await sign({ alg: 'HS256', key: secret }))).toBeNull();
    const pss = (await importJWK(privateJwk, 'PS256')) as CryptoKey;
    expect(await check(await sign({ alg: 'PS256', key: pss }))).toBeNull();
  });

  it('refuses a discovery document naming another issuer, and an unreadable provider', async () => {
    const token = await sign();
    expect(await check(token, { issuer: `${origin}/application/o/impostor` })).toBeNull();
    expect(await check(token, { issuer: `${origin}/nowhere` })).toBeNull();
  });
});

describe('completeOIDCFlow', () => {
  const run = (nonce = 'n0nce') =>
    completeOIDCFlow('code', 'https://sky.test/auth/callback', nonce);

  it('completes on a signed token of this flow, reading the claims it carries', async () => {
    tokenToServe = await sign();
    expect(await run()).toMatchObject({ sub: 'sub-1', formation: 'ICM' });
  });

  it('stops before userinfo on a forged token or a token of another flow', async () => {
    const other = await generateKeyPair('RS256');
    const before = userinfoCalls;
    tokenToServe = await sign({ key: other.privateKey });
    expect(await run()).toBeNull();
    tokenToServe = await sign();
    expect(await run('another-flow')).toBeNull();
    expect(userinfoCalls).toBe(before);
  });

  it('refuses a userinfo answer about another subject than the verified token', async () => {
    tokenToServe = await sign();
    userinfoSub = 'somebody-else';
    try {
      expect(await run()).toBeNull();
    } finally {
      userinfoSub = 'sub-1';
    }
  });
});
