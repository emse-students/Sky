/**
 * The admin import on a REAL database in a throwaway folder (the `merge-log.bun.ts` pattern), with
 * the real vetting scripts: an uploaded file is migrated and vetted BESIDE the live database, and
 * only a file that passes replaces it, by rename. A refused file leaves the live database as it was.
 *
 * Run by `bun test` (`bun run test:db`): the database module opens `bun:sqlite`.
 */
import { describe, it, expect, beforeAll, afterAll, spyOn } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');
type ImportEvent = RequestEvent<Record<string, never>, '/api/admin/import'>;
type ImportModule = typeof import('../src/routes/api/admin/import/+server');

const realRoot = process.cwd();
let root: string;
let database: Db;
let importModule: ImportModule;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-import-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  for (const script of [
    'migrate-auth.js',
    'migrate-drop-dead-schema.js',
    'check-db-integrity.js',
  ]) {
    fs.copyFileSync(path.join(realRoot, 'scripts', script), path.join(root, 'scripts', script));
  }
  process.chdir(root);
  database = await import('#lib/server/database.js');
  expect(database.DB_PATH.startsWith(root)).toBe(true);
  importModule = await import('../src/routes/api/admin/import/+server');
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[admin-import test] temporary folder not removed:', (e as Error).message);
  }
});

/** A copy of the live database, edited by `edit`, as the bytes an admin would upload. */
function uploadOf(edit: (db: ReturnType<Db['getDatabase']>) => void): Buffer<ArrayBuffer> {
  const copy = path.join(root, `upload-${Date.now()}-${Math.random()}.db`);
  database.getDatabase().exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  const { Database } = require('bun:sqlite') as typeof import('bun:sqlite');
  const db = new Database(copy);
  edit(db as unknown as ReturnType<Db['getDatabase']>);
  db.close();
  // Left in the throwaway folder: Windows holds a just-closed SQLite file for a moment.
  return fs.readFileSync(copy);
}

async function postImport(bytes: Buffer<ArrayBuffer>): Promise<Response> {
  const form = new FormData();
  form.append('database', new File([bytes], 'sky.db'));
  return importModule.POST({
    request: new Request('http://sky.test/api/admin/import', { method: 'POST', body: form }),
    locals: { user: { id: 'admin', role: 'admin' } },
  } as unknown as ImportEvent);
}

function liveIds(): string[] {
  return (
    database.getDatabase().prepare('SELECT id FROM people ORDER BY id').all() as { id: string }[]
  ).map((r) => r.id);
}

function leftovers(prefix: string): string[] {
  return fs
    .readdirSync(path.join(root, 'database'))
    .filter((f) => f.startsWith(`sky.db.${prefix}`));
}

describe('the admin import', () => {
  it('refuses a file holding a pair linked twice, and the live database is untouched', async () => {
    database
      .getDatabase()
      .prepare("INSERT INTO people (id, first_name, last_name) VALUES ('live', 'L', 'L')")
      .run();
    const bad = uploadOf((db) => {
      db.exec(`DROP INDEX ${database.RELATIONSHIP_PAIR_INDEX}`);
      db.exec(
        "INSERT INTO people (id, first_name, last_name) VALUES ('p', 'P', 'P'), ('f', 'F', 'F');" +
          "INSERT INTO relationships (source_id, target_id, type) VALUES ('p', 'f', 'adoption'), ('p', 'f', 'parrainage');"
      );
    });

    const response = await postImport(bad);

    expect(response.status).toBe(422);
    expect(liveIds()).toEqual(['live']);
    expect(leftovers('import-')).toEqual([]);
    expect(leftovers('backup-')).toEqual([]);
  });

  it('swaps a vetted file in, keeps the replaced one as a backup, and bounds the backups', async () => {
    // A backup an admin made by hand is not the import's to delete.
    const handMade = path.join(root, 'database', 'sky.db.backup-before-something-123');
    fs.writeFileSync(handMade, 'kept');
    for (let i = 0; i < importModule.KEPT_IMPORT_BACKUPS + 2; i++) {
      const good = uploadOf((db) => {
        db.prepare('INSERT INTO people (id, first_name, last_name) VALUES (?, ?, ?)').run(
          `imported-${i}`,
          'I',
          'I'
        );
      });
      const response = await postImport(good);
      expect(response.status).toBe(200);
      expect(liveIds()).toContain(`imported-${i}`);
      // Distinct millisecond stamps for the backups' names.
      await Bun.sleep(5);
    }

    expect(leftovers('import-')).toEqual([]);
    expect(leftovers('backup-').filter((f) => /^sky\.db\.backup-\d+$/.test(f))).toHaveLength(
      importModule.KEPT_IMPORT_BACKUPS
    );
    expect(fs.existsSync(handMade)).toBe(true);
  });

  it('keeps the live database whole when the swap itself fails', async () => {
    const before = liveIds();
    const good = uploadOf((db) => {
      db.prepare("INSERT INTO people (id, first_name, last_name) VALUES ('never', 'N', 'N')").run();
    });
    const backupsBefore = leftovers('backup-');
    const rename = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    });
    let response: Response;
    try {
      response = await postImport(good);
    } finally {
      rename.mockRestore();
    }

    expect(response.status).toBe(500);
    expect(liveIds()).toEqual(before);
    expect(leftovers('backup-')).toEqual(backupsBefore);
    expect(leftovers('import-')).toEqual([]);
  });

  it('turns a WAL-mode upload back to the rollback journal before it goes live', async () => {
    const wal = uploadOf((db) => {
      db.exec('PRAGMA journal_mode = WAL');
    });
    expect(wal[18]).toBe(2);

    expect((await postImport(wal)).status).toBe(200);

    const mode = database.getDatabase().prepare('PRAGMA journal_mode').get() as {
      journal_mode: string;
    };
    expect(mode.journal_mode).toBe('delete');
  });
});

describe('a missing database in production', () => {
  it('is refused, never recreated empty', () => {
    const live = database.DB_PATH;
    const aside = `${live}.aside`;
    database.closeDatabase();
    fs.renameSync(live, aside);
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(() => database.getDatabase()).toThrow(database.MissingDatabaseError);
      expect(fs.existsSync(live)).toBe(false);
    } finally {
      process.env.NODE_ENV = env;
      fs.renameSync(aside, live);
    }
    expect(liveIds().length).toBeGreaterThan(0);
  });
});
