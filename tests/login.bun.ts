/**
 * A sign-in on a REAL database in a throwaway folder (the `merge-log.bun.ts` pattern): the subject
 * is the identity. A name edited in MiConnect - an accent added or removed - updates the fiche the
 * subject is linked to on the next sign-in, and never creates a second fiche.
 *
 * Run by `bun test` (`bun run test:db`): the database module opens `bun:sqlite`.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');
type Identity = import('#lib/server/database.js').OidcIdentity;

const realRoot = process.cwd();
let root: string;
let database: Db;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-login-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  expect(database.DB_PATH.startsWith(root)).toBe(true);
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[login test] temporary folder not removed:', (e as Error).message);
  }
});

beforeEach(() => {
  database
    .getDatabase()
    .exec('DELETE FROM sessions; DELETE FROM relationships; DELETE FROM people;');
});

/** The fiches, as `id first last`. */
function fiches(): string[] {
  const rows = database
    .getDatabase()
    .prepare('SELECT id, first_name, last_name FROM people ORDER BY id')
    .all() as Array<{ id: string; first_name: string; last_name: string }>;
  return rows.map((r) => `${r.id} ${r.first_name} ${r.last_name}`);
}

const identity = (sub: string, firstName: string, lastName: string): Identity => ({
  sub,
  firstName,
  lastName,
  level: 2024,
  formation: null,
  role: 'user',
});

describe('a sign-in after a name change in MiConnect', () => {
  it('renames the linked fiche and creates no second one', () => {
    const first = database.resolveLogin(identity('sub-a', 'Élodie', 'Testé'));
    expect(first).toEqual({ kind: 'linked', personId: 'sub-a', created: true });

    const second = database.resolveLogin(identity('sub-a', 'Elodie', 'Teste'));

    expect(second).toEqual({ kind: 'linked', personId: 'sub-a', created: false });
    expect(fiches()).toEqual(['sub-a Elodie Teste']);
  });

  it('claims an unlinked placeholder whose name differs only by accents and case', () => {
    database
      .getDatabase()
      .prepare(
        "INSERT INTO people (id, first_name, last_name, level) VALUES ('elodie.teste', 'elodie', 'TESTE', 2024)"
      )
      .run();

    const resolution = database.resolveLogin(identity('sub-a', 'Élodie', 'Testé'));

    expect(resolution).toEqual({ kind: 'linked', personId: 'elodie.teste', created: false });
    expect(fiches()).toEqual(['elodie.teste Élodie Testé']);
  });

  it('says so when a new subject duplicates a linked fiche of the same name and promo', () => {
    database.resolveLogin(identity('sub-a', 'Élodie', 'Testé'));
    const warn = spyOn(console, 'warn');

    database.resolveLogin(identity('sub-b', 'Elodie', 'Teste'));

    expect(fiches()).toEqual(['sub-a Élodie Testé', 'sub-b Elodie Teste']);
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes('a new fiche duplicates 1 linked fiche(s)'))
    ).toBe(true);
    warn.mockRestore();
  });
});
