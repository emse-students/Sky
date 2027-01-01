// @vitest-environment node
/**
 * The avatar and Canari proxies and the step-up refusal log neither the account's full subject, nor
 * an id built from a name, nor a URL that carries one. The database is mocked; `fetch` fails the way
 * the runtime does, quoting the URL.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { LOG_LEVELS, leaks, logLine } from './helpers/log-capture';

const SUB = '6f1c2a4e-0b7d-4c1e-9a55-3f0e8b2d7c10';
const ID = 'quentine.zorglub';

const mocks = vi.hoisted(() => {
  process.env.MIGALLERY_API_KEY = 'mock-key';
  process.env.CANARI_API_KEY = 'mock-key';
  return { lookupFails: false };
});
vi.mock('#lib/server/database.js', () => ({
  getPersonAuthSub: () => '6f1c2a4e-0b7d-4c1e-9a55-3f0e8b2d7c10',
  getPersonById: () => {
    if (mocks.lookupFails) throw new Error('no row for quentine.zorglub');
    return null;
  },
}));

import { GET as avatar } from '../src/routes/api/avatar/[id]/+server';
import { GET as canari } from '../src/routes/api/canari/[id]/+server';
import { logStepUpRefusal } from '#lib/server/handoff/step-up.js';

const lines: string[] = [];
const realFetch = globalThis.fetch;

beforeAll(() => {
  for (const level of LOG_LEVELS) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(logLine(args));
    });
  }
});
afterAll(() => {
  vi.restoreAllMocks();
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  lines.length = 0;
  mocks.lookupFails = false;
});

const answerWith = (fn: (url: string) => Promise<unknown>) => {
  globalThis.fetch = fn as unknown as typeof fetch;
};
const unreachable = () =>
  answerWith(async (url) => {
    throw new TypeError(`cannot reach ${url} for ${SUB}`);
  });
const event = { params: { id: ID } } as never;
const personal = [SUB.slice(0, 9), ID];

describe('the proxy and step-up log lines', () => {
  it('keeps the diagnosis of an unreachable MiGallery without the URL or the subject', async () => {
    unreachable();
    await avatar(event);
    expect(lines.join('\n')).toContain('TypeError message=cannot reach <url> for <id>');
    expect(leaks(lines, personal)).toEqual([]);
  });

  it('says that the initials lookup failed', async () => {
    unreachable();
    mocks.lookupFails = true;
    await avatar(event);
    expect(lines.join('\n')).toContain('initials lookup failed for named');
    expect(leaks(lines, personal)).toEqual([]);
  });

  it('keeps the Canari refusal and failure anonymous', async () => {
    answerWith(async () => new Response(null, { status: 502 }));
    await canari(event);
    expect(lines.join('\n')).toContain('profile 6f1c2a4e -> HTTP 502');

    unreachable();
    await canari(event);
    expect(lines.join('\n')).toContain(
      'profile fetch failed: TypeError message=cannot reach <url>'
    );
    expect(leaks(lines, personal)).toEqual([]);
  });

  it('names the refused route, not the path', () => {
    logStepUpRefusal('DELETE', '/api/admin/people/[id]');
    expect(lines.join('\n')).toContain('Refused DELETE /api/admin/people/[id]');
    expect(leaks(lines, personal)).toEqual([]);
  });
});
