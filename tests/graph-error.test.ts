import { describe, it, expect, vi } from 'vitest';

vi.mock('#lib/server/database.js', () => ({
  recalculatePositions: vi.fn(() => Promise.reject(new Error('layout crashed at /app/x'))),
  exportGraphData: vi.fn(() => {
    throw new Error('SQLITE_CORRUPT at /app/database/sky.db');
  }),
}));

import { GET } from '../src/routes/api/graph/+server';
import { POST as recalc } from '../src/routes/api/admin/positions/recalc/+server';

describe('GET /api/graph failure', () => {
  it('does not echo the internal error message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await (GET as unknown as () => Response)();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('SQLITE');
    expect(text).not.toContain('/app/database');
    expect(errorSpy).toHaveBeenCalled();
  });
});

describe('POST /api/admin/positions/recalc failure', () => {
  it('does not echo the internal error message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await (recalc as unknown as (e: unknown) => Promise<Response>)({
      locals: { user: { role: 'admin' } },
    });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('/app/x');
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});

describe('graphStore.load on a failing API', () => {
  it('logs the failure and keeps the previous graph instead of drawing an empty one', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({ error: 'x' }) })
    );
    const { graphStore } = await import('#lib/stores/graphStore.js');
    const { get } = await import('svelte/store');
    const before = get(graphStore);

    await graphStore.load();

    expect(get(graphStore)).toEqual(before);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('HTTP 500'));
    vi.unstubAllGlobals();
  });
});
