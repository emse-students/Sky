import { describe, it, expect, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';

vi.mock('#lib/server/database.js', () => ({
  getDatabase: vi.fn(),
  recalculatePositions: vi.fn(() => Promise.resolve()),
  addParrainage: vi.fn(),
  removeRelationshipById: vi.fn(),
  getRelationshipById: vi.fn(() => null),
  findPeopleByName: vi.fn(() => []),
  createPlaceholderAndLink: vi.fn(() => 'new.id'),
  getPersonById: vi.fn(),
  getPersonAuthSub: vi.fn(),
  countPersonRelations: vi.fn(() => 0),
  isRelationKind: vi.fn(() => true),
  isSameFamily: vi.fn(() => true),
  updatePlaceholderIdentity: vi.fn(() => true),
  deletePlaceholderPerson: vi.fn(),
  RelationError: class extends Error {},
  RelationWarning: class extends Error {},
}));

import { POST, DELETE } from '../src/routes/api/relationships/+server';
import { PUT } from '../src/routes/api/relatives/[id]/+server';
import {
  addParrainage,
  createPlaceholderAndLink,
  getRelationshipById,
  removeRelationshipById,
  updatePlaceholderIdentity,
} from '#lib/server/database.js';

const user = { id: 'me.me', role: 'user' };
const event = (body: string, params = {}) =>
  ({
    request: new Request('http://x/', { method: 'POST', body }),
    locals: { user },
    params,
  }) as unknown as RequestEvent<never, never>;

import { beforeEach } from 'vitest';

describe('entourage input validation', () => {
  beforeEach(() => vi.clearAllMocks());

  it('answers 400 on malformed JSON instead of throwing', async () => {
    expect((await POST(event('{oops') as never)).status).toBe(400);
    expect((await DELETE(event('[]') as never)).status).toBe(400);
    expect((await PUT(event('null', { id: 'a.b' }) as never)).status).toBe(400);
  });

  it('rejects a new person whose name is too long or not a string', async () => {
    const long = 'x'.repeat(5000);
    const tooLong = await POST(
      event(
        JSON.stringify({
          type: 'parrainage',
          role: 'fillot',
          newPerson: { firstName: long, lastName: 'Doe', level: 2024 },
        })
      ) as never
    );
    expect(tooLong.status).toBe(400);
    const notString = await POST(
      event(
        JSON.stringify({
          type: 'parrainage',
          newPerson: { firstName: 12, lastName: { a: 1 }, level: 2024 },
        })
      ) as never
    );
    expect(notString.status).toBe(400);
    expect(createPlaceholderAndLink).not.toHaveBeenCalled();
  });

  it('rejects a non-integer relationshipId', async () => {
    expect((await DELETE(event('{"relationshipId":"1; DROP"}') as never)).status).toBe(400);
  });

  it('rejects a too-long name on a placeholder edit', async () => {
    const res = await PUT(
      event(JSON.stringify({ prenom: 'x'.repeat(500), nom: 'Doe', level: 2024 }), {
        id: 'a.b',
      }) as never
    );
    expect(res.status).toBe(400);
  });

  it('rejects an invalid role, a non-object newPerson and a control character', async () => {
    const base = {
      type: 'parrainage',
      newPerson: { firstName: 'Ada', lastName: 'Doe', level: 2024 },
    };
    expect((await POST(event(JSON.stringify({ ...base, role: 'cousin' })) as never)).status).toBe(
      400
    );
    expect(
      (await POST(event(JSON.stringify({ type: 'parrainage', newPerson: 'Ada' })) as never)).status
    ).toBe(400);
    const bell = String.fromCharCode(7);
    const res = await POST(
      event(
        JSON.stringify({ ...base, newPerson: { ...base.newPerson, firstName: 'A' + bell } })
      ) as never
    );
    expect(res.status).toBe(400);
  });

  describe('positive paths', () => {
    it('POST creates a trimmed new person and links it', async () => {
      const res = await POST(
        event(
          JSON.stringify({
            type: 'parrainage',
            role: 'parrain',
            newPerson: { firstName: '  Ada ', lastName: ' Doe  ', level: 2020 },
          })
        ) as never
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, personId: 'new.id' });
      expect(createPlaceholderAndLink).toHaveBeenCalledWith(
        'Ada',
        'Doe',
        2020,
        'me.me',
        'me.me',
        'parrain',
        'parrainage',
        []
      );
    });

    it('POST links an existing target', async () => {
      const res = await POST(
        event(JSON.stringify({ type: 'parrainage', role: 'fillot', targetId: 'x.y' })) as never
      );
      expect(res.status).toBe(200);
      expect(addParrainage).toHaveBeenCalledWith('me.me', 'x.y', 'parrainage', []);
    });

    it('PUT stores the trimmed identity', async () => {
      const res = await PUT(
        event(JSON.stringify({ prenom: ' Ada ', nom: ' Doe ', level: 2020 }), {
          id: 'a.b',
        }) as never
      );
      expect(res.status).toBe(200);
      expect(updatePlaceholderIdentity).toHaveBeenCalledWith('a.b', 'Ada', 'Doe', 2020);
    });

    it('DELETE removes an existing link', async () => {
      vi.mocked(getRelationshipById).mockReturnValueOnce({
        id: 3,
        source_id: 'me.me',
        target_id: 'x.y',
      } as never);
      const res = await DELETE(event('{"relationshipId":3}') as never);
      expect(res.status).toBe(200);
      expect(removeRelationshipById).toHaveBeenCalledWith(3);
    });
  });
});
