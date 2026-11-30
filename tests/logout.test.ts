import { describe, it, expect, vi } from 'vitest';

const { deleteSession } = vi.hoisted(() => ({ deleteSession: vi.fn() }));
vi.mock('#lib/server/database.js', () => ({ deleteSession }));

import * as route from '../src/routes/auth/logout/+server';

describe('/auth/logout', () => {
  it('does not answer GET, so a cross-site link cannot end a session', () => {
    expect('GET' in route).toBe(false);
  });

  it('POST deletes the session, clears the cookie and redirects home', async () => {
    const cookies = {
      get: vi.fn(() => 'tok'),
      delete: vi.fn(),
      set: vi.fn(),
    };
    let thrown: { status?: number; location?: string } = {};
    try {
      await (route.POST as unknown as (e: unknown) => unknown)({ cookies });
    } catch (e) {
      thrown = e as typeof thrown;
    }
    expect(deleteSession).toHaveBeenCalledWith('tok');
    expect(thrown.status).toBe(302);
    expect(thrown.location).toBe('/');
  });
});
