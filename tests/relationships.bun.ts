/**
 * The godparent link rules on a REAL database in a throwaway folder (the `merge-log.bun.ts`
 * pattern), and the `POST /api/relationships` contract. Owner decision 2026-11-27: the same
 * promotion is valid; the promo ORDER and GAP are WARNINGS the caller acknowledges with
 * `confirm: [code]`; caps, cycles, self-links, duplicates and an unknown promo stay refusals.
 *
 * Run by `bun test` (`bun run test:db`): the database module opens `bun:sqlite`.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, spyOn } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');
type PostEvent = RequestEvent<Record<string, never>, '/api/relationships'>;

const realRoot = process.cwd();
let root: string;
let database: Db;
let post: (event: PostEvent) => Promise<Response> | Response;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-relationships-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  expect(database.DB_PATH.startsWith(root)).toBe(true);
  post = (await import('../src/routes/api/relationships/+server')).POST as typeof post;
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[relationships test] temporary folder not removed:', (e as Error).message);
  }
});

beforeEach(() => {
  database.getDatabase().prepare('DELETE FROM relationships').run();
  database.getDatabase().prepare('DELETE FROM people').run();
});

function addPerson(id: string, level: number | null): void {
  database
    .getDatabase()
    .prepare("INSERT INTO people (id, first_name, last_name, level) VALUES (?, 'A', ?, ?)")
    .run(id, id.toUpperCase(), level);
}

function linkCount(): number {
  return (
    database.getDatabase().prepare('SELECT COUNT(*) AS n FROM relationships').get() as { n: number }
  ).n;
}

function peopleCount(): number {
  return (database.getDatabase().prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number })
    .n;
}

/** The error a call throws, or null. */
function thrown(fn: () => void): { code?: string } | null {
  try {
    fn();
  } catch (e) {
    return e as { code?: string };
  }
  return null;
}

describe('addParrainage promo rules', () => {
  it('links the same promotion with no warning', () => {
    addPerson('p', 2025);
    addPerson('f', 2025);
    database.addParrainage('p', 'f', 'parrainage');
    expect(linkCount()).toBe(1);
  });

  it('links 2023 -> 2026 (3 years) with no warning', () => {
    addPerson('p', 2023);
    addPerson('f', 2026);
    database.addParrainage('p', 'f', 'parrainage');
    expect(linkCount()).toBe(1);
  });

  it('warns on a gap, writes nothing, and links once the code is acknowledged', () => {
    addPerson('p', 2022);
    addPerson('f', 2026);
    const err = thrown(() => database.addParrainage('p', 'f', 'parrainage'));
    expect(err).toBeInstanceOf(database.RelationWarning);
    expect(err?.code).toBe('PROMO_GAP');
    expect(linkCount()).toBe(0);
    database.addParrainage('p', 'f', 'parrainage', ['PROMO_GAP']);
    expect(linkCount()).toBe(1);
  });

  it('warns on a godchild older than the godparent', () => {
    addPerson('p', 2026);
    addPerson('f', 2025);
    const err = thrown(() => database.addParrainage('p', 'f', 'parrainage'));
    expect(err).toBeInstanceOf(database.RelationWarning);
    expect(err?.code).toBe('PROMO_ORDER');
    expect(linkCount()).toBe(0);
  });

  it('does not accept the wrong acknowledgement', () => {
    addPerson('p', 2026);
    addPerson('f', 2025);
    const err = thrown(() => database.addParrainage('p', 'f', 'parrainage', ['PROMO_GAP']));
    expect(err).toBeInstanceOf(database.RelationWarning);
    expect(linkCount()).toBe(0);
  });

  it('keeps an unknown promo a refusal, whatever is acknowledged', () => {
    addPerson('p', null);
    addPerson('f', 2025);
    const err = thrown(() =>
      database.addParrainage('p', 'f', 'parrainage', ['PROMO_GAP', 'PROMO_ORDER'])
    );
    expect(err).toBeInstanceOf(database.RelationError);
    expect(err).not.toBeInstanceOf(database.RelationWarning);
    expect(err?.code).toBe('PROMO_UNKNOWN');
  });

  it('keeps self-link, duplicate, caps and cycles hard even when acknowledged', () => {
    const ack = ['PROMO_GAP', 'PROMO_ORDER'];
    addPerson('a', 2024);
    addPerson('b', 2025);
    addPerson('c', 2025);
    expect(thrown(() => database.addParrainage('a', 'a', 'parrainage', ack))?.code).toBe('SELF');
    database.addParrainage('a', 'b', 'parrainage');
    expect(thrown(() => database.addParrainage('a', 'b', 'parrainage', ack))?.code).toBe(
      'DUPLICATE'
    );
    // b already has an official godparent.
    expect(thrown(() => database.addParrainage('c', 'b', 'parrainage', ack))?.code).toBe(
      'MAX_PARRAIN'
    );
    // b -> a would close a cycle.
    expect(thrown(() => database.addParrainage('b', 'a', 'adoption', ack))?.code).toBe('CYCLE');
  });

  it('rolls a new star back when the link only warns', () => {
    addPerson('p', 2020);
    const err = thrown(() =>
      database.createPlaceholderAndLink('New', 'Star', 2026, 'p', 'p', 'fillot', 'parrainage')
    );
    expect(err).toBeInstanceOf(database.RelationWarning);
    expect(peopleCount()).toBe(1);
    database.createPlaceholderAndLink('New', 'Star', 2026, 'p', 'p', 'fillot', 'parrainage', [
      'PROMO_GAP',
    ]);
    expect(peopleCount()).toBe(2);
    expect(linkCount()).toBe(1);
  });
});

describe('POST /api/relationships contract', () => {
  function request(body: unknown): PostEvent {
    return {
      request: new Request('http://sky.test/api/relationships', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      locals: { user: { id: 'me', role: 'user' } },
    } as unknown as PostEvent;
  }

  it('answers a typed warning, then creates the link on the acknowledgement', async () => {
    addPerson('me', 2022);
    addPerson('f', 2026);
    const first = await post(request({ type: 'parrainage', role: 'fillot', targetId: 'f' }));
    expect(first.status).toBe(409);
    const body = (await first.json()) as { warning: boolean; code: string; error: string };
    expect(body.warning).toBe(true);
    expect(body.code).toBe('PROMO_GAP');
    expect(typeof body.error).toBe('string');
    expect(linkCount()).toBe(0);

    const second = await post(
      request({ type: 'parrainage', role: 'fillot', targetId: 'f', confirm: [body.code] })
    );
    expect(second.status).toBe(200);
    expect(linkCount()).toBe(1);
  });

  it('ignores an unknown acknowledgement value', async () => {
    addPerson('me', 2022);
    addPerson('f', 2026);
    const res = await post(
      request({ type: 'parrainage', role: 'fillot', targetId: 'f', confirm: ['CYCLE', 7, null] })
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as { warning: boolean }).warning).toBe(true);
    expect(linkCount()).toBe(0);
  });

  it('answers a hard refusal as { error, code } without the warning flag', async () => {
    addPerson('me', 2025);
    const res = await post(request({ type: 'parrainage', role: 'fillot', targetId: 'me' }));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { warning?: boolean; code: string };
    expect(body.code).toBe('SELF');
    expect(body.warning).toBeUndefined();
  });

  it('links the same promotion on the first call', async () => {
    addPerson('me', 2025);
    addPerson('f', 2025);
    const res = await post(request({ type: 'parrainage', role: 'fillot', targetId: 'f' }));
    expect(res.status).toBe(200);
    expect(linkCount()).toBe(1);
  });
});

describe('one link per pair of fiches, whatever its type', () => {
  /** A raw row, as an import or an old database holds it - no rule on the way in. */
  function rawLink(source: string, target: string, type: string): void {
    database
      .getDatabase()
      .prepare('INSERT INTO relationships (source_id, target_id, type) VALUES (?, ?, ?)')
      .run(source, target, type);
  }

  function pairIndexExists(): boolean {
    return (
      database
        .getDatabase()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get(database.RELATIONSHIP_PAIR_INDEX) != null
    );
  }

  beforeEach(() => {
    addPerson('p', 2023);
    addPerson('f', 2024);
  });

  it('the bulk primitive skips a link whose pair is already held in another type, and says so', () => {
    const warn = spyOn(console, 'warn');
    expect(database.createRelationship({ source: 'p', target: 'f', type: 'adoption' })).toBe(true);

    expect(database.createRelationship({ source: 'p', target: 'f', type: 'parrainage' })).toBe(
      false
    );

    expect(linkCount()).toBe(1);
    expect(
      warn.mock.calls.some((c) =>
        /skips a parrainage link: .* \(adoption\) already links/.test(String(c[0]))
      )
    ).toBe(true);
    warn.mockRestore();
  });

  it('the bulk primitive skips a self-link', () => {
    expect(database.createRelationship({ source: 'p', target: 'p', type: 'adoption' })).toBe(false);
    expect(linkCount()).toBe(0);
  });

  it('the schema refuses a second link of another type to the same pair', () => {
    expect(pairIndexExists()).toBe(true);
    rawLink('p', 'f', 'adoption');
    expect(() => rawLink('p', 'f', 'parrainage')).toThrow();
  });

  it('an imported database holding such a pair is refused by the integrity check', () => {
    // The admin import runs this script on the uploaded file and restores the backup when it fails.
    const scripts = path.join(root, 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    fs.copyFileSync(
      path.join(realRoot, 'scripts', 'check-db-integrity.js'),
      path.join(scripts, 'check-db-integrity.js')
    );
    const check = () =>
      Bun.spawnSync([process.execPath, path.join(scripts, 'check-db-integrity.js')], { cwd: root });
    // A file without the rebuild mark is refused: rebuild-db.js would wipe it at the next start.
    const unmarked = check();
    expect(unmarked.exitCode).toBe(1);
    expect(unmarked.stderr.toString()).toContain('rebuild_v1_done');
    database
      .getDatabase()
      .prepare("INSERT OR IGNORE INTO metadata (key, value) VALUES ('rebuild_v1_done', 'test')")
      .run();
    expect(check().exitCode).toBe(0);

    database.getDatabase().exec(`DROP INDEX ${database.RELATIONSHIP_PAIR_INDEX}`);
    rawLink('p', 'f', 'adoption');
    rawLink('p', 'f', 'parrainage');
    const refused = check();

    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("1 paire(s) de fiches liees plus d'une fois");
    database.getDatabase().prepare("DELETE FROM relationships WHERE type = 'parrainage'").run();
    expect(database.ensureOneLinkPerPair(database.getDatabase())).toBe(true);
  });

  it('a database still holding such a pair starts, names the rows, and takes the index once repaired', () => {
    const db = database.getDatabase();
    db.exec(`DROP INDEX ${database.RELATIONSHIP_PAIR_INDEX}`);
    rawLink('p', 'f', 'adoption');
    rawLink('p', 'f', 'parrainage');
    const error = spyOn(console, 'error');

    expect(database.ensureOneLinkPerPair(db)).toBe(false);
    expect(pairIndexExists()).toBe(false);
    expect(
      error.mock.calls.some((c) =>
        /rows \d+,\d+ \((adoption,parrainage|parrainage,adoption)\)/.test(String(c[0]))
      )
    ).toBe(true);
    error.mockRestore();

    db.prepare("DELETE FROM relationships WHERE type = 'parrainage'").run();
    expect(database.ensureOneLinkPerPair(db)).toBe(true);
    expect(pairIndexExists()).toBe(true);
  });
});
