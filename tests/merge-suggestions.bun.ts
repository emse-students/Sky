/**
 * `getMergeSuggestions` on a REAL database in a throwaway folder (the `merge-log.bun.ts` pattern):
 * the fast scan answers exactly what the naive pairwise definition does, and its cache is dropped
 * by every write that can change the answer. Run by `bun test` (`bun run test:db`).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');

const realRoot = process.cwd();
let root: string;
let database: Db;
let fmt: typeof import('#lib/utils/format.js');

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-suggestions-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  fmt = await import('#lib/utils/format.js');
  expect(database.DB_PATH.startsWith(root)).toBe(true);
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[suggestions test] temporary folder not removed:', (e as Error).message);
  }
});

beforeEach(() => {
  const db = database.getDatabase();
  db.prepare('DELETE FROM ignored_merge_pairs').run();
  db.prepare('DELETE FROM relationships').run();
  db.prepare('DELETE FROM people').run();
});

function add(id: string, first: string, last: string, level: number | null, sub: string | null) {
  database
    .getDatabase()
    .prepare('INSERT INTO people (id, first_name, last_name, level, auth_sub) VALUES (?,?,?,?,?)')
    .run(id, first, last, level, sub);
}

/** The definition, written the slow obvious way: the oracle the fast scan must agree with. */
function naive(limit: number) {
  const people = database
    .getDatabase()
    .prepare('SELECT id, first_name, last_name, level, auth_sub FROM people')
    .all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
    auth_sub: string | null;
  }[];
  const out: { a: string; b: string; distance: number }[] = [];
  for (let i = 0; i < people.length; i++) {
    for (let j = i + 1; j < people.length; j++) {
      const A = people[i];
      const B = people[j];
      if (A.auth_sub !== null && B.auth_sub !== null) continue;
      if (A.level !== null && B.level !== null && Math.abs(A.level - B.level) > 3) continue;
      const d = fmt.nameDistance(A.last_name, A.first_name, B.last_name, B.first_name);
      if (d > fmt.NAME_MATCH_MAX_DISTANCE) continue;
      out.push({ a: A.id, b: B.id, distance: d });
    }
  }
  out.sort((x, y) => x.distance - y.distance);
  return out.slice(0, limit);
}

const ids = (list: { a: { id: string }; b: { id: string }; distance: number }[]) =>
  list.map((s) => ({ a: s.a.id, b: s.b.id, distance: s.distance }));

describe('getMergeSuggestions', () => {
  it('answers what the pairwise definition answers, in the same order', () => {
    let seed = 11;
    const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const names = ['Dupont', 'Dupond', 'Martin', 'Martine', 'Durand', 'Lefevre', 'Lefebvre', 'Roy'];
    const firsts = ['Jean', 'Jaen', 'Anne', 'Hanne', 'Luc', 'Lucas', 'Eve'];
    for (let i = 0; i < 120; i++) {
      const pick = <T>(a: T[]) => a[Math.floor(next() * a.length)];
      add(
        'p' + i,
        pick(firsts),
        pick(names),
        next() < 0.2 ? null : 2010 + Math.floor(next() * 8),
        next() < 0.3 ? 'sub' + i : null
      );
    }
    expect(ids(database.getMergeSuggestions(100000))).toEqual(naive(100000));
    expect(ids(database.getMergeSuggestions(5))).toEqual(naive(5));
  });

  it('serves the cache until a write, then recomputes (people, ignored pairs, reopened handle)', () => {
    add('a', 'Jean', 'Dupont', 2020, null);
    add('b', 'Jean', 'Dupond', 2020, null);
    expect(database.getMergeSuggestions()).toHaveLength(1);

    // A new near-duplicate appears: the cached list must not hide it.
    add('c', 'Jean', 'Dupont', 2021, null);
    expect(database.getMergeSuggestions()).toHaveLength(3);

    // An ignored pair leaves the list at once.
    database.ignoreMergePair('a', 'c');
    expect(ids(database.getMergeSuggestions()).some((s) => s.a === 'a' && s.b === 'c')).toBe(false);

    // A removal leaves the list at once.
    database.getDatabase().prepare("DELETE FROM people WHERE id = 'b'").run();
    expect(database.getMergeSuggestions()).toHaveLength(0);

    // The admin import replaces the file and drops the handle: a new handle never reads the old list.
    database.closeDatabase();
    expect(database.getMergeSuggestions()).toHaveLength(0);
    add('d', 'Jean', 'Dupond', 2020, null);
    expect(database.getMergeSuggestions().length).toBeGreaterThan(0);
  });
});
