/**
 * The return-to cookie across the sign-in: login sets it (validated), the callback and the link
 * action re-validate it, follow it and delete it, and the callback's refusal and error branches
 * delete it too. The database and the OIDC exchange are mocked at the module boundary.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  claims: { sub: 's', firstName: 'A', lastName: 'B', promo: 2026, formation: 'ICM' } as unknown,
  resolution: { kind: 'ok', personId: 'p1', created: false } as unknown,
  admitted: true,
}));

vi.mock('#lib/server/oidc.js', () => ({
  generateAuthorizationUrl: () => 'https://idp.example/authorize',
  getIssuerOrigin: () => 'https://idp.example',
  completeOIDCFlow: async () => {
    if (mocks.claims instanceof Error) throw mocks.claims;
    return mocks.claims;
  },
}));
vi.mock('#lib/server/database.js', () => ({
  resolveLogin: () => mocks.resolution,
  createPendingLink: () => 'pending-token',
  deleteExpiredSessions: () => {},
  deleteExpiredPendingLinks: () => {},
  getPersonRoleByAuthSub: () => 'user',
  recalculatePositions: async () => {},
  getPendingLink: () => ({ sub: 's', firstName: 'A', lastName: 'B' }),
  deletePendingLink: () => {},
  getLinkCandidates: () => [],
  linkPersonAuth: () => {},
  createAuthedPerson: () => 'new-person',
  getPersonIdByAuthSub: () => 'already-linked',
}));
vi.mock('#lib/server/session.js', () => ({ openSignedInSession: () => {} }));
vi.mock('#lib/server/admission.js', () => ({
  admits: () => mocks.admitted,
  roleAtSignIn: () => 'user',
}));

import { GET as login } from '../src/routes/auth/login/+server';
import { GET as callback } from '../src/routes/auth/callback/+server';
import { actions as linkActions } from '../src/routes/auth/link/+page.server';
import { RETURN_TO_COOKIE } from '../src/lib/return-to';

/** A minimal cookie jar recording sets and deletes. */
function jar(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const deleted: string[] = [];
  return {
    values,
    deleted,
    get: (k: string) => values.get(k),
    set: (k: string, v: string) => void values.set(k, v),
    delete: (k: string) => {
      deleted.push(k);
      values.delete(k);
    },
  };
}

/** Runs a handler that throws its answer; returns what it threw. */
async function thrown(fn: () => unknown): Promise<{ status?: number; location?: string }> {
  try {
    await fn();
  } catch (e) {
    return e as { status?: number; location?: string };
  }
  throw new Error('expected a throw');
}

const callbackEvent = (c: ReturnType<typeof jar>) =>
  ({
    cookies: c,
    url: new URL('https://sky.example/auth/callback?code=c&state=st'),
  }) as never;

beforeEach(() => {
  mocks.claims = { sub: 's', firstName: 'A', lastName: 'B', promo: 2026, formation: 'ICM' };
  mocks.resolution = { kind: 'ok', personId: 'p1', created: false };
  mocks.admitted = true;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

describe('/auth/login', () => {
  const run = (search: string, c = jar()) =>
    thrown(() =>
      login({ cookies: c, url: new URL(`https://sky.example/auth/login${search}`) } as never)
    ).then(() => c);

  it('stores a valid returnTo in the cookie', async () => {
    const c = await run('?returnTo=%2Ftree%3Fid%3Dp42');
    expect(c.values.get(RETURN_TO_COOKIE)).toBe('/tree?id=p42');
  });

  it('stores nothing for an open redirect and clears a stale cookie', async () => {
    const c = await run('?returnTo=%2F%2Fevil.example', jar({ [RETURN_TO_COOKIE]: '/old' }));
    expect(c.values.has(RETURN_TO_COOKIE)).toBe(false);
    expect(c.deleted).toContain(RETURN_TO_COOKIE);
  });
});

describe('/auth/callback', () => {
  const base = { __oidc_state: 'st' };

  it('redirects to the stored path and deletes the cookie', async () => {
    const c = jar({ ...base, [RETURN_TO_COOKIE]: '/tree?id=p42' });
    const out = await thrown(() => callback(callbackEvent(c)));
    expect(out.location).toBe('/tree?id=p42');
    expect(c.deleted).toContain(RETURN_TO_COOKIE);
  });

  it('re-validates the cookie: a tampered value lands on /', async () => {
    const c = jar({ ...base, [RETURN_TO_COOKIE]: '//evil.example' });
    expect((await thrown(() => callback(callbackEvent(c)))).location).toBe('/');
  });

  it('lands on / without a cookie', async () => {
    const c = jar(base);
    expect((await thrown(() => callback(callbackEvent(c)))).location).toBe('/');
  });

  it('deletes the cookie when the ICM gate refuses', async () => {
    mocks.admitted = false;
    const c = jar({ ...base, [RETURN_TO_COOKIE]: '/tree' });
    expect((await thrown(() => callback(callbackEvent(c)))).location).toBe('/unauthorized');
    expect(c.deleted).toContain(RETURN_TO_COOKIE);
  });

  it('deletes the cookie when the exchange fails', async () => {
    mocks.claims = new Error('idp down');
    const c = jar({ ...base, [RETURN_TO_COOKIE]: '/tree' });
    expect((await thrown(() => callback(callbackEvent(c)))).status).toBe(500);
    expect(c.deleted).toContain(RETURN_TO_COOKIE);
  });

  it('deletes the cookie on an invalid state', async () => {
    const c = jar({ __oidc_state: 'other', [RETURN_TO_COOKIE]: '/tree' });
    expect((await thrown(() => callback(callbackEvent(c)))).status).toBe(400);
    expect(c.deleted).toContain(RETURN_TO_COOKIE);
  });

  it('uses the state and nonce cookies once, whatever the outcome', async () => {
    const both = { __oidc_state: 'st', __oidc_nonce: 'n' };
    for (const [initial, claims] of [
      [both, mocks.claims],
      [both, new Error('idp down')],
      [{ ...both, __oidc_state: 'other' }, mocks.claims],
    ] as const) {
      mocks.claims = claims;
      const c = jar(initial);
      await thrown(() => callback(callbackEvent(c)));
      expect(c.values.has('__oidc_state')).toBe(false);
      expect(c.values.has('__oidc_nonce')).toBe(false);
    }
  });

  it('keeps the cookie for /auth/link, which still needs it', async () => {
    mocks.resolution = { kind: 'choice', candidates: [{}] };
    const c = jar({ ...base, [RETURN_TO_COOKIE]: '/tree' });
    expect((await thrown(() => callback(callbackEvent(c)))).location).toBe('/auth/link');
    expect(c.deleted).not.toContain(RETURN_TO_COOKIE);
    expect(c.values.get(RETURN_TO_COOKIE)).toBe('/tree');
  });
});

describe('/auth/link action', () => {
  const run = (c: ReturnType<typeof jar>) => {
    const body = new FormData();
    body.set('choice', 'new');
    return thrown(() =>
      linkActions.default({
        cookies: c,
        request: { formData: async () => body },
      } as never)
    );
  };

  it('follows the stored path and deletes the cookie', async () => {
    const c = jar({ __pending_link: 't', [RETURN_TO_COOKIE]: '/admin/people' });
    expect((await run(c)).location).toBe('/admin/people');
    expect(c.deleted).toContain(RETURN_TO_COOKIE);
  });

  it('re-validates the cookie', async () => {
    const c = jar({ __pending_link: 't', [RETURN_TO_COOKIE]: 'https://evil.example' });
    expect((await run(c)).location).toBe('/');
  });
});
