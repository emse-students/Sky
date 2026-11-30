import { describe, it, expect, vi } from 'vitest';

vi.mock('#lib/server/database.js', () => ({
  exportGraphData: vi.fn(() => {
    throw new Error('SQLITE_CORRUPT at /srv/app/database/sky.db');
  }),
}));

import { GET } from '../src/routes/api/graph/+server';

describe('GET /api/graph failure', () => {
  it('does not echo the internal error message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await (GET as unknown as () => Response)();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('SQLITE');
    expect(text).not.toContain('/srv');
  });
});
