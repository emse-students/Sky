/**
 * Canari's Alumni merge, Sky's half (`src/lib/server/alumni-merge/`), on a REAL database in a
 * throwaway folder (the `merge-log.bun.ts` pattern: `bun:sqlite` exists only under Bun), driven by
 * tokens signed here as Canari's site-jobs worker signs them (ES256, `typ: canari-merge+jwt`,
 * audience `sky`, claims `mode`, `dup`, `target`, `jti`), verified by the vendored
 * `src/lib/server/handoff/alumni-merge-verify.ts`.
 *
 * Pinned: the three outcomes and the `erase` mode (its token carries no `target`); a replay answers `absent` and changes nothing;
 * `mergePeople` keeps the clubs and drops a link between the two fiches; the role is never carried;
 * every table of the schema is classified (a new one fails here); the token refused when absent,
 * expired, of another audience, of another `typ`, or when the trust is unset, and answered 503 when
 * Canari's keys cannot be fetched; no subject, fiche id or name is logged. After the review of
 * 2026-11-29: a fiche keyed by the duplicate's subject is re-keyed (the target's subject on a
 * transfer, a `prenom.nom` slug on an erase), so `people.id` keeps no trace of it; `mergePeople`
 * keeps one row per club, drops a link the survivor already has (only on a UNIQUE violation), and
 * reports the graph rules the survivor breaks. After its re-check: the star map is recomputed after
 * every outcome that changed a fiche; a re-key whose key is taken falls back to the name slug, a slug
 * collision is settled, `created_by` follows, and a fiche still keyed by the subject but unlinked is
 * re-keyed too; the broken-rules line counts the godchild maximum.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose';

type Db = typeof import('#lib/server/database.js');
type Handle = typeof import('../src/lib/server/alumni-merge/handle');

const realRoot = process.cwd();
let root: string;
let database: Db;
let handle: Handle;

const ISSUER = 'https://canari.example';
const DUP = 'd0d0d0d0-1111-4000-8000-000000000001';
const TARGET = 'aaaaaaaa-2222-4000-8000-000000000002';
const NOW = new Date(1_800_000_000_000);
const NOW_S = Math.floor(NOW.getTime() / 1000);

const { privateKey, publicKey } = await generateKeyPair('ES256');
const jwk = { ...(await exportJWK(publicKey)), kid: 'test', alg: 'ES256', use: 'sig' };
const trust: { issuer: string; keys: JWTVerifyGetKey } = {
  issuer: ISSUER,
  keys: createLocalJWKSet({ keys: [jwk] }),
};

/** A call token as Canari's worker signs it; `overrides` breaks one thing at a time. */
async function mint(
  overrides: {
    aud?: string;
    typ?: string;
    iat?: number;
    exp?: number;
    /** `null` leaves the claim out; the default is `transfer`. Canari always signs one. */
    mode?: string | null;
    dup?: string;
    /** `null` leaves the claim out; the default is the target for a transfer, none for an erase. */
    target?: string | null;
  } = {}
): Promise<string> {
  const iat = overrides.iat ?? NOW_S - 1;
  const claims: Record<string, unknown> = {
    iss: ISSUER,
    aud: overrides.aud ?? 'sky',
    dup: overrides.dup ?? DUP,
    jti: 'job-0001',
    iat,
    exp: overrides.exp ?? iat + 60,
  };
  const mode = overrides.mode === undefined ? 'transfer' : overrides.mode;
  if (mode !== null) claims.mode = mode;
  // As Canari signs it: a transfer names its target, an erase never does.
  const target =
    overrides.target === undefined ? (mode === 'erase' ? null : TARGET) : overrides.target;
  if (target !== null) claims.target = target;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256', typ: overrides.typ ?? 'canari-merge+jwt', kid: 'test' })
    .sign(privateKey);
}

async function call(token: string | null, t: typeof trust | null = trust) {
  return handle.handleAlumniMerge({
    authorization: token === null ? null : `Bearer ${token}`,
    trust: t,
    now: NOW,
  });
}

const logged: string[] = [];

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-alumni-merge-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  expect(database.DB_PATH.startsWith(root)).toBe(true);
  handle = await import('../src/lib/server/alumni-merge/handle');
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
  }
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[alumni-merge test] temporary folder not removed:', (e as Error).message);
  }
});

const db = () => database.getDatabase();

function addPerson(id: string, sub: string | null, role = 'user'): void {
  db()
    .prepare(
      `INSERT INTO people (id, first_name, last_name, level, auth_sub, formation, role, last_login)
       VALUES (?, 'Bea', 'Martin', 2020, ?, 'ICM', ?, 1)`
    )
    .run(id, sub, role);
}

function link(source: string, target: string, type = 'parrainage'): void {
  db()
    .prepare('INSERT INTO relationships (source_id, target_id, type) VALUES (?, ?, ?)')
    .run(source, target, type);
}

function rows<T>(sql: string, ...params: string[]): T[] {
  return db()
    .prepare(sql)
    .all(...params) as T[];
}

/** The duplicate's account with a session, a pending link choice and a handoff redemption. */
function seedDuplicateAccount(id = DUP): void {
  addPerson(id, DUP, 'admin');
  db()
    .prepare(
      "INSERT INTO sessions (token, person_id, expires_at) VALUES ('tok-dup', ?, 9999999999)"
    )
    .run(id);
  db()
    .prepare(
      "INSERT INTO pending_links (token, sub, expires_at) VALUES ('pend-dup', ?, 9999999999)"
    )
    .run(DUP);
  db()
    .prepare(
      "INSERT INTO handoff_redemptions (jti, sub, exp, redeemed_at) VALUES ('h-dup', ?, 1, 1)"
    )
    .run(DUP);
  db().prepare("INSERT INTO associations (person_id, name) VALUES (?, 'BDE')").run(id);
}

function traceOfDuplicateSubject(): number {
  return (
    rows<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM people WHERE auth_sub = ?1 OR id = ?1)
            + (SELECT COUNT(*) FROM relationships WHERE source_id = ?1 OR target_id = ?1)
            + (SELECT COUNT(*) FROM associations WHERE person_id = ?1)
            + (SELECT COUNT(*) FROM pending_links WHERE sub = ?1)
            + (SELECT COUNT(*) FROM handoff_redemptions WHERE sub = ?1) AS n`,
      DUP
    )[0]?.n ?? -1
  );
}

/** The trace of {@link seedDuplicateAccount} left as it is: its fiche, club, pending link, redemption. */
const UNTOUCHED_TRACE = 4;

beforeEach(() => {
  logged.length = 0;
  db().exec(`DELETE FROM sessions; DELETE FROM pending_links; DELETE FROM handoff_redemptions;
             DELETE FROM associations; DELETE FROM relationships; DELETE FROM merge_log;
             DELETE FROM ignored_merge_pairs; DELETE FROM onboarding; DELETE FROM people;`);
  addPerson('godparent', null);
  addPerson('godchild', null);
});

describe('the transfer', () => {
  it('moves the account onto the target when the target has no record: transferred', async () => {
    seedDuplicateAccount();
    link('godparent', DUP);

    const answer = await call(await mint());

    expect(answer).toEqual({ status: 200, body: { outcome: 'transferred' } });
    const [record] = rows<{ id: string; auth_sub: string; role: string }>(
      'SELECT id, auth_sub, role FROM people WHERE auth_sub = ?',
      TARGET
    );
    // The record IS the person: its graph and role stay, its subject - and its key, since the
    // duplicate's sign-in keyed it by its subject - are the target's.
    expect(record).toEqual({ id: TARGET, auth_sub: TARGET, role: 'admin' });
    expect(rows('SELECT 1 FROM relationships WHERE target_id = ?', TARGET)).toHaveLength(1);
    expect(rows('SELECT person_id FROM associations')).toEqual([{ person_id: TARGET }]);
    expect(rows('SELECT 1 FROM sessions')).toHaveLength(0);
    expect(traceOfDuplicateSubject()).toBe(0);
  });

  it('merges into the target record when it exists: merged, links and clubs moved, role dropped', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    link('godparent', DUP);
    link(DUP, 'godchild', 'adoption');
    link(DUP, 'kept', 'adoption');
    db().prepare('INSERT INTO ignored_merge_pairs (a_id, b_id) VALUES (?, ?)').run(DUP, 'godchild');

    const answer = await call(await mint());

    expect(answer).toEqual({ status: 200, body: { outcome: 'merged' } });
    expect(rows('SELECT 1 FROM people WHERE id = ?', DUP)).toHaveLength(0);
    expect(rows('SELECT role FROM people WHERE id = ?', 'kept')).toEqual([{ role: 'user' }]);
    expect(rows('SELECT source_id, target_id, type FROM relationships ORDER BY source_id')).toEqual(
      [
        { source_id: 'godparent', target_id: 'kept', type: 'parrainage' },
        { source_id: 'kept', target_id: 'godchild', type: 'adoption' },
      ]
    );
    expect(rows('SELECT person_id, name FROM associations')).toEqual([
      { person_id: 'kept', name: 'BDE' },
    ]);
    expect(rows('SELECT merged_by, removed_id, kept_id FROM merge_log')).toEqual([
      { merged_by: 'alumni-merge', removed_id: DUP, kept_id: 'kept' },
    ]);
    expect(rows('SELECT 1 FROM ignored_merge_pairs')).toHaveLength(0);
    expect(traceOfDuplicateSubject()).toBe(0);
    expect(logged.some((l) => l.includes('dropped role=admin'))).toBe(true);
  });

  it('answers absent when the duplicate never signed in to Sky, and writes nothing', async () => {
    addPerson('kept', TARGET);

    const answer = await call(await mint());

    expect(answer).toEqual({ status: 200, body: { outcome: 'absent' } });
    expect(rows('SELECT 1 FROM merge_log')).toHaveLength(0);
    expect(rows('SELECT auth_sub FROM people WHERE id = ?', 'kept')).toEqual([
      { auth_sub: TARGET },
    ]);
  });

  it.each(['transferred', 'merged'])(
    'a retry after %s answers absent and changes nothing',
    async (first) => {
      seedDuplicateAccount();
      if (first === 'merged') addPerson('kept', TARGET);
      link('godparent', DUP);
      expect((await call(await mint())).body).toEqual({ outcome: first });
      const before = rows('SELECT * FROM people ORDER BY id');
      const relationsBefore = rows('SELECT * FROM relationships ORDER BY id');
      const logBefore = rows('SELECT * FROM merge_log');

      // Canari did not record the first answer, so it calls again with the same job id.
      const again = await call(await mint());

      expect(again).toEqual({ status: 200, body: { outcome: 'absent' } });
      expect(rows('SELECT * FROM people ORDER BY id')).toEqual(before);
      expect(rows('SELECT * FROM relationships ORDER BY id')).toEqual(relationsBefore);
      expect(rows('SELECT * FROM merge_log')).toEqual(logBefore);
    }
  );

  it('leaves everything as it was when the transaction fails', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    db().exec(
      "CREATE TRIGGER refuse_merge_log BEFORE INSERT ON merge_log BEGIN SELECT RAISE(ABORT, 'refused'); END"
    );
    try {
      await expect(call(await mint())).rejects.toThrow();
    } finally {
      db().exec('DROP TRIGGER refuse_merge_log');
    }
    expect(rows('SELECT auth_sub FROM people WHERE id = ?', DUP)).toEqual([{ auth_sub: DUP }]);
    expect(rows('SELECT 1 FROM sessions')).toHaveLength(1);
    expect(rows('SELECT 1 FROM pending_links')).toHaveLength(1);
  });
});

describe('mergePeople, as the alumni merge drives it', () => {
  it('keeps ONE row per club when both fiches list it', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    db().prepare("INSERT INTO associations (person_id, name) VALUES ('kept', ' bde ')").run();
    db().prepare("INSERT INTO associations (person_id, name) VALUES (?, 'Cercle')").run(DUP);

    expect((await call(await mint())).body).toEqual({ outcome: 'merged' });
    expect(rows('SELECT person_id, name FROM associations ORDER BY name')).toEqual([
      { person_id: 'kept', name: ' bde ' },
      { person_id: 'kept', name: 'Cercle' },
    ]);
  });

  it('drops a link the survivor already has (a UNIQUE collision), and keeps the rest', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    link('godparent', DUP);
    link('godparent', 'kept');
    link(DUP, 'godchild');

    expect((await call(await mint())).body).toEqual({ outcome: 'merged' });
    expect(rows('SELECT source_id, target_id, type FROM relationships ORDER BY source_id')).toEqual(
      [
        { source_id: 'godparent', target_id: 'kept', type: 'parrainage' },
        { source_id: 'kept', target_id: 'godchild', type: 'parrainage' },
      ]
    );
    expect(logged.some((l) => l.includes('dropped a duplicate incoming parrainage link'))).toBe(
      true
    );
  });

  it('rolls back on a failure that is not a duplicate, deleting no link', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    link('godparent', DUP);
    db().exec(
      "CREATE TRIGGER refuse_move BEFORE UPDATE ON relationships BEGIN SELECT RAISE(ABORT, 'refused'); END"
    );
    try {
      await expect(call(await mint())).rejects.toThrow();
    } finally {
      db().exec('DROP TRIGGER refuse_move');
    }
    expect(rows('SELECT source_id, target_id FROM relationships')).toEqual([
      { source_id: 'godparent', target_id: DUP },
    ]);
    expect(rows('SELECT 1 FROM people WHERE id = ?', DUP)).toHaveLength(1);
  });

  it('reports, in one line, the graph rules the survivor now breaks', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    addPerson('other-godparent', null);
    link('godparent', DUP);
    link('other-godparent', 'kept');
    expect((await call(await mint())).body).toEqual({ outcome: 'merged' });
    const lines = logged.filter((l) => l.includes('broken graph rule'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('types over the godparent maximum=1');
    expect(lines[0]).toContain('cycle=0');
  });
});

describe('the re-key and the star map (the re-check of 2026-11-29)', () => {
  const positionsFile = () => path.join(root, 'database', 'positions.json');
  const positioned = (): string[] =>
    Object.keys(JSON.parse(fs.readFileSync(positionsFile(), 'utf8')));

  it('recomputes the star map after a transfer: the re-keyed fiche is positioned under its new id', async () => {
    seedDuplicateAccount();
    link('godparent', DUP);
    fs.rmSync(positionsFile(), { force: true });

    expect((await call(await mint())).body).toEqual({ outcome: 'transferred' });
    await database.positionsSettled(); // the layout runs on a worker, after the answer

    expect(positioned()).toContain(TARGET);
    expect(positioned()).not.toContain(DUP);
  });

  it('does not recompute on absent', async () => {
    fs.rmSync(positionsFile(), { force: true });
    expect((await call(await mint())).body).toEqual({ outcome: 'absent' });
    await database.positionsSettled();
    expect(fs.existsSync(positionsFile())).toBe(false);
  });

  it("keys the record by its name when the target's subject already keys another fiche", async () => {
    seedDuplicateAccount();
    addPerson(TARGET, null);

    expect((await call(await mint())).body).toEqual({ outcome: 'transferred' });

    expect(rows('SELECT id FROM people WHERE auth_sub = ?', TARGET)).toEqual([
      { id: 'bea.martin' },
    ]);
    expect(traceOfDuplicateSubject()).toBe(0);
    expect(logged.some((l) => l.includes('already keyed by the target subject'))).toBe(true);
  });

  it('settles a slug collision when an erase keeps a named placeholder', async () => {
    addPerson('bea.martin', null);
    seedDuplicateAccount();
    link('godparent', DUP);

    expect((await call(await mint({ mode: 'erase' }))).body).toEqual({ outcome: 'erased' });

    expect(rows('SELECT 1 FROM people WHERE id = ?', 'bea.martin.2020')).toHaveLength(1);
    expect(rows('SELECT target_id FROM relationships')).toEqual([{ target_id: 'bea.martin.2020' }]);
    expect(traceOfDuplicateSubject()).toBe(0);
  });

  it('makes the wizard state follow the re-key (transfer, slug and erase paths)', async () => {
    const mark = (id: string) =>
      db()
        .prepare(
          "INSERT INTO onboarding (person_id, opened, tour_state) VALUES (?, 1, 'dismissed')"
        )
        .run(id);
    // Transfer: the duplicate's fiche is re-keyed onto the target subject.
    seedDuplicateAccount();
    mark(DUP);
    expect((await call(await mint())).body).toEqual({ outcome: 'transferred' });
    expect(rows('SELECT person_id, tour_state FROM onboarding')).toEqual([
      { person_id: TARGET, tour_state: 'dismissed' },
    ]);
  });

  it('makes the wizard state follow a slug re-key (the target subject keys another fiche)', async () => {
    seedDuplicateAccount();
    addPerson(TARGET, null);
    db().prepare('INSERT INTO onboarding (person_id, opened) VALUES (?, 1)').run(DUP);
    expect((await call(await mint())).body).toEqual({ outcome: 'transferred' });
    expect(rows('SELECT person_id FROM onboarding')).toEqual([{ person_id: 'bea.martin' }]);
  });

  it('makes the wizard state follow an erase that keeps a placeholder', async () => {
    seedDuplicateAccount();
    link('godparent', DUP);
    db().prepare('INSERT INTO onboarding (person_id, opened) VALUES (?, 1)').run(DUP);
    expect((await call(await mint({ mode: 'erase' }))).body).toEqual({ outcome: 'erased' });
    expect(rows('SELECT person_id FROM onboarding')).toEqual([{ person_id: 'bea.martin' }]);
  });

  it('drops the duplicate wizard state when its fiche is merged away, keeping the survivor own', async () => {
    seedDuplicateAccount();
    addPerson(TARGET, TARGET);
    db().prepare('INSERT INTO onboarding (person_id, opened) VALUES (?, 1)').run(DUP);
    db()
      .prepare("INSERT INTO onboarding (person_id, tour_state) VALUES (?, 'completed')")
      .run(TARGET);
    expect((await call(await mint())).body).toEqual({ outcome: 'merged' });
    expect(rows('SELECT person_id, tour_state FROM onboarding')).toEqual([
      { person_id: TARGET, tour_state: 'completed' },
    ]);
  });

  it('makes created_by follow the re-key', async () => {
    seedDuplicateAccount();
    db()
      .prepare(
        "INSERT INTO people (id, first_name, last_name, created_by) VALUES ('made.here', 'Ana', 'Roy', ?)"
      )
      .run(DUP);

    expect((await call(await mint())).body).toEqual({ outcome: 'transferred' });

    expect(rows('SELECT created_by FROM people WHERE id = ?', 'made.here')).toEqual([
      { created_by: TARGET },
    ]);
  });

  it('re-keys a fiche still keyed by the subject but no longer linked to it, once', async () => {
    addPerson(DUP, null);
    link('godparent', DUP);

    expect((await call(await mint())).body).toEqual({ outcome: 'absent' });
    expect(rows('SELECT 1 FROM people WHERE id = ?', 'bea.martin')).toHaveLength(1);
    expect(traceOfDuplicateSubject()).toBe(0);
    expect(logged.some((l) => l.includes('not linked to it was re-keyed'))).toBe(true);

    const before = rows('SELECT * FROM people ORDER BY id');
    expect((await call(await mint())).body).toEqual({ outcome: 'absent' });
    expect(rows('SELECT * FROM people ORDER BY id')).toEqual(before);
  });

  it('counts a godchild maximum broken by the merge', async () => {
    seedDuplicateAccount();
    addPerson('kept', TARGET);
    for (const child of ['c1', 'c2', 'c3', 'c4']) addPerson(child, null);
    link('kept', 'c1');
    link('kept', 'c2');
    link(DUP, 'c3');
    link(DUP, 'c4');

    expect((await call(await mint())).body).toEqual({ outcome: 'merged' });

    const line = logged.find((l) => l.includes('broken graph rule'));
    expect(line).toContain('over the godchild maximum=1');
  });
});

describe('the erase-only mode (the target was erased in the meantime)', () => {
  it('turns a record in the graph back into a placeholder: erased', async () => {
    seedDuplicateAccount();
    link('godparent', DUP);

    const answer = await call(await mint({ mode: 'erase' }));

    expect(answer).toEqual({ status: 200, body: { outcome: 'erased' } });
    // A named placeholder, keyed by its name as every placeholder is: no longer by the subject.
    expect(
      rows(
        'SELECT id, auth_sub, role, formation, last_login FROM people WHERE id = ?',
        'bea.martin'
      )
    ).toEqual([
      { id: 'bea.martin', auth_sub: null, role: 'user', formation: null, last_login: null },
    ]);
    expect(rows('SELECT 1 FROM relationships WHERE target_id = ?', 'bea.martin')).toHaveLength(1);
    expect(rows('SELECT 1 FROM people WHERE auth_sub = ?', TARGET)).toHaveLength(0);
    expect(traceOfDuplicateSubject()).toBe(0);
    expect(rows('SELECT 1 FROM sessions')).toHaveLength(0);
  });

  it("deletes a record that is in nobody else's graph", async () => {
    addPerson(DUP, DUP);

    expect((await call(await mint({ mode: 'erase' }))).body).toEqual({ outcome: 'erased' });
    expect(rows('SELECT 1 FROM people WHERE id = ?', DUP)).toHaveLength(0);
    expect((await call(await mint({ mode: 'erase' }))).body).toEqual({ outcome: 'absent' });
  });

  it('refuses an erase token that names a target, and a transfer token that names none', async () => {
    seedDuplicateAccount();
    expect((await call(await mint({ mode: 'erase', target: TARGET }))).status).toBe(401);
    expect((await call(await mint({ mode: 'transfer', target: null }))).status).toBe(401);
    expect(traceOfDuplicateSubject()).toBe(UNTOUCHED_TRACE);
  });

  it('refuses a token without a mode (no default)', async () => {
    seedDuplicateAccount();
    expect(await call(await mint({ mode: null }))).toEqual({
      status: 401,
      body: { outcome: 'invalid' },
    });
    expect(traceOfDuplicateSubject()).toBe(UNTOUCHED_TRACE);
  });

  it('refuses an unknown mode', async () => {
    seedDuplicateAccount();
    expect((await call(await mint({ mode: 'steal' }))).status).toBe(401);
    expect(traceOfDuplicateSubject()).toBeGreaterThan(0);
  });
});

describe('the authentication', () => {
  it.each([
    ['no token', null, 'invalid'],
    ['another audience', { aud: 'migallery' }, 'wrong_audience'],
    ['another typ (a sign-in handoff token)', { typ: 'canari-handoff+jwt' }, 'invalid'],
    ['an expired token', { iat: NOW_S - 600, exp: NOW_S - 540 }, 'expired'],
    ['a lifetime above 60 s', { iat: NOW_S - 1, exp: NOW_S + 3600 }, 'too_long'],
  ] as const)('refuses %s with 401 and changes nothing', async (_what, overrides, outcome) => {
    seedDuplicateAccount();
    const answer = await call(overrides === null ? null : await mint(overrides));
    expect(answer).toEqual({ status: 401, body: { outcome } });
    expect(traceOfDuplicateSubject()).toBe(UNTOUCHED_TRACE);
  });

  it('refuses a token signed by another key', async () => {
    seedDuplicateAccount();
    const other = await generateKeyPair('ES256');
    const forged = await new SignJWT({
      mode: 'transfer',
      iss: ISSUER,
      aud: 'sky',
      dup: DUP,
      target: TARGET,
      jti: 'x',
      iat: NOW_S,
      exp: NOW_S + 60,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'canari-merge+jwt', kid: 'test' })
      .sign(other.privateKey);
    expect((await call(forged)).status).toBe(401);
    expect(traceOfDuplicateSubject()).toBe(UNTOUCHED_TRACE);
  });

  it("answers 503 keys_unavailable when Canari's keys cannot be fetched, and changes nothing", async () => {
    seedDuplicateAccount();
    const answer = await call(await mint(), {
      issuer: ISSUER,
      keys: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    expect(answer).toEqual({ status: 503, body: { outcome: 'keys_unavailable' } });
    expect(traceOfDuplicateSubject()).toBe(UNTOUCHED_TRACE);
  });

  it('refuses every call with 503 when the trust is not configured', async () => {
    seedDuplicateAccount();
    expect(await call(await mint(), null)).toEqual({
      status: 503,
      body: { outcome: 'not_configured' },
    });
    expect(traceOfDuplicateSubject()).toBe(UNTOUCHED_TRACE);
  });

  it('blocks a call whose duplicate is its target (409, typed)', async () => {
    seedDuplicateAccount();
    const token = await new SignJWT({
      mode: 'transfer',
      iss: ISSUER,
      aud: 'sky',
      dup: DUP,
      target: DUP,
      jti: 'x',
      iat: NOW_S,
      exp: NOW_S + 60,
    })
      .setProtectedHeader({ alg: 'ES256', typ: 'canari-merge+jwt', kid: 'test' })
      .sign(privateKey);
    expect(await call(token)).toEqual({
      status: 409,
      body: { code: 'ALUMNI_MERGE_SAME_SUBJECT' },
    });
  });
});

describe('what the merge touches', () => {
  it('classifies every table of the schema (a new table must be placed in a list)', () => {
    const tables = rows<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
    ).map((t) => t.name);
    const classified: readonly string[] = Object.values(database.ALUMNI_MERGE_TABLES).flat();
    expect(tables.filter((t) => !classified.includes(t))).toEqual([]);
  });

  it('logs no subject whole, no fiche id and no name', async () => {
    seedDuplicateAccount();
    addPerson('zoe.bernard', TARGET);
    addPerson('alex.durand', null);
    addPerson('chloe.petit', null);
    // Every warn line of a merge fires: a duplicate link each way, a shared club, a broken rule.
    link('alex.durand', DUP);
    link('alex.durand', 'zoe.bernard');
    link(DUP, 'chloe.petit');
    link('zoe.bernard', 'chloe.petit');
    link('chloe.petit', 'zoe.bernard', 'adoption');
    db().prepare("INSERT INTO associations (person_id, name) VALUES ('zoe.bernard', 'BDE')").run();
    expect((await call(await mint())).body).toEqual({ outcome: 'merged' });
    expect(logged.some((l) => l.includes('dropped a duplicate outgoing'))).toBe(true);
    expect(logged.some((l) => l.includes('club row'))).toBe(true);
    expect(logged.some((l) => l.includes('broken graph rule'))).toBe(true);
    for (const secret of [DUP, TARGET, 'alex.durand', 'chloe.petit', 'zoe.bernard', 'Martin']) {
      expect(logged.filter((l) => l.includes(secret))).toEqual([]);
    }
  });
});
