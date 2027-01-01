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

import { LOG_LEVELS, leaks, logLine } from './helpers/log-capture';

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

describe('what the account and entourage lines print', () => {
  it('never a full subject nor an id built from a name', async () => {
    const sub = '6f1c2a4e-0b7d-4c1e-9a55-3f0e8b2d7c10';
    const lines: string[] = [];
    const spies = LOG_LEVELS.map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(logLine(args));
      })
    );
    try {
      const named = database.createPlaceholderPerson('Quentine', 'Zorglub', 2024, sub);
      expect(named).toBe('quentine.zorglub');
      // A near name is a fuzzy candidate: the line of `resolveLogin` that counts them.
      expect(database.resolveLogin(identity(sub, 'Quentine', 'Zorglubb')).kind).toBe('choice');
      const own = database.createAuthedPerson(identity(sub, 'Ada', 'Autre'));
      const linked = database.createPlaceholderAndLink(
        'Bertille',
        'Machin',
        2025,
        sub,
        named,
        'fillot',
        'parrainage'
      );
      database.addParrainage(named, own, 'adoption', ['PROMO_ORDER', 'PROMO_GAP']);
      database.setPersonRole(named, 'user');
      database.unlinkPersonAuth(named);
      database.relinkSelf(own, linked, 'no-session');

      const { POST } = await import('../src/routes/api/admin/merge/+server');
      const response = await POST({
        locals: { user: { id: sub, role: 'admin' } },
        request: new Request('https://sky.example/api/admin/merge', {
          method: 'POST',
          body: JSON.stringify({ sourceId: 'nul.personne', targetId: named }),
        }),
      } as never);
      expect(response.status).toBe(404);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    for (const line of [
      'fuzzy candidate(s) for sub=6f1c2a4e',
      'createPlaceholderPerson id=named by=6f1c2a4e',
      'createPlaceholderAndLink center=named',
      'addParrainage source=named',
      'setPersonRole id=named',
      'unlinkPersonAuth id=named',
      'relinkSelf 6f1c2a4e',
      '[Merge] Refused: fiche named',
    ]) {
      expect(lines.join('\n')).toContain(line);
    }
    expect(
      leaks(lines, [
        sub.slice(0, 9),
        'quentine.zorglub',
        'bertille.machin',
        'nul.personne',
        'Zorglub',
      ])
    ).toEqual([]);
  });
});
