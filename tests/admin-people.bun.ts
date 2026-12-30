/**
 * The administration list on a REAL database in a throwaway folder: keyset pages walk the whole
 * roster exactly once in (last_name, first_name, id) order, the search matches what the client-side
 * filter used to (name, id, promo; accents and case folded in JS), the page size is capped, and the
 * order is served by the index. Run by `bun test` (`bun run test:db`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');

const realRoot = process.cwd();
let root: string;
let database: Db;
const N = 1234;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-admin-people-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  const db = database.getDatabase();
  const insert = db.prepare(
    'INSERT INTO people (id, first_name, last_name, level, auth_sub) VALUES (?,?,?,?,?)'
  );
  db.transaction(() => {
    for (let i = 0; i < N; i++) {
      // Many shared last names, so the (first_name, id) tie-breakers are exercised.
      insert.run(
        `id${i}`,
        `Prenom${i % 7}`,
        `NOM${i % 50}`,
        2000 + (i % 25),
        i % 10 === 0 ? `sub${i}` : null
      );
    }
    insert.run('hel', 'Hélène', 'ÉLUARD', 2020, null);
  })();
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[admin-people test] temporary folder not removed:', (e as Error).message);
  }
});

function walk(search?: string, limit = 100) {
  const ids: string[] = [];
  let after: string | null = null;
  let first: ReturnType<Db['listPeopleAdmin']> | null = null;
  do {
    const page = database.listPeopleAdmin({ search, limit, after });
    first ??= page;
    ids.push(...page.people.map((p) => p.id));
    after = page.nextCursor;
  } while (after);
  return { ids, first: first! };
}

describe('listPeopleAdmin', () => {
  it('walks the roster once, in index order, whatever the page size', () => {
    const expected = (
      database
        .getDatabase()
        .prepare('SELECT id FROM people ORDER BY last_name, first_name, id')
        .all() as { id: string }[]
    ).map((r) => r.id);
    for (const limit of [1, 37, 100, 500]) {
      expect(walk(undefined, limit).ids).toEqual(expected);
    }
  });

  it('counts the whole table and the matches on the first page only', () => {
    const { first } = walk('nom7', 5);
    expect(first.total).toBe(N + 1);
    expect(first.matched).toBe(Math.ceil((N - 7) / 50)); // ids with i % 50 === 7
    const second = database.listPeopleAdmin({ search: 'nom7', limit: 5, after: first.nextCursor });
    expect(second.matched).toBeNull();
  });

  it('matches name, id and promo like the old client filter, with accents and case folded', () => {
    expect(walk('hélène').ids).toEqual(['hel']);
    expect(walk('ÉLUARD').ids).toEqual(['hel']);
    expect(walk('id1233').ids).toEqual(['id1233']);
    const promo = walk('2024').ids;
    expect(promo.length).toBe(Math.floor(N / 25) + (N % 25 > 24 ? 1 : 0));
    expect(walk('no-such-person').ids).toEqual([]);
  });

  it('caps the page size and refuses a cursor it did not issue', () => {
    expect(database.listPeopleAdmin({ limit: 10_000 }).people.length).toBe(
      database.ADMIN_PEOPLE_PAGE_MAX
    );
    expect(database.listPeopleAdmin({ limit: Number.NaN }).people.length).toBe(
      database.ADMIN_PEOPLE_PAGE_DEFAULT
    );
    expect(() => database.listPeopleAdmin({ after: 'not-a-cursor' })).toThrow(
      database.InvalidCursorError
    );
  });

  it('serves the order from the index, with no sort step', () => {
    const plan = database
      .getDatabase()
      .prepare(
        'EXPLAIN QUERY PLAN SELECT id FROM people WHERE (last_name, first_name, id) > (?,?,?) ORDER BY last_name, first_name, id'
      )
      .all('a', 'b', 'c') as { detail: string }[];
    const text = plan.map((r) => r.detail).join(' | ');
    expect(text).toContain('idx_people_name_order');
    expect(text).not.toContain('TEMP B-TREE');
  });

  it('counts for the dashboard without rows', () => {
    expect(database.getAdminCounts()).toEqual({ people: N + 1, relationships: 0 });
  });
});
