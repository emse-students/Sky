import fs from 'fs';
import path from 'path';
import { Database } from 'bun:sqlite';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { DB_PATH, closeDatabase } from '#lib/server/database.js';

const execFileAsync = promisify(execFile);

/** Replaced databases kept next to the live one, newest first; older ones are deleted. */
export const KEPT_IMPORT_BACKUPS = 3;

/** Why an import was refused, as the admin screen words it. */
export type ImportRefusal = 'invalid' | 'stray_wal';

/** The result of {@link importDatabaseFile}. An unexpected failure throws instead. */
export type ImportOutcome = { imported: true } | { imported: false; reason: ImportRefusal };

/** The scripts that bring an uploaded file to the schema the code expects, in order. */
const MIGRATION_SCRIPTS = ['scripts/migrate-auth.js', 'scripts/migrate-drop-dead-schema.js'];

/** The script that vets a migrated file; it fails on anything the code cannot serve. */
const INTEGRITY_SCRIPT = 'scripts/check-db-integrity.js';

/**
 * Deletes all but the {@link KEPT_IMPORT_BACKUPS} newest `<db>.backup-<epoch ms>` files. A backup
 * is how an admin undoes an import by hand (the import replaces EVERYTHING); a handful covers a bad
 * import noticed late, and an unbounded pile only fills the disk. A name that is not exactly that
 * shape (a backup an admin made by hand) is never touched.
 */
function pruneBackups(): void {
  const dir = path.dirname(DB_PATH);
  const prefix = `${path.basename(DB_PATH)}.backup-`;
  const backups = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(prefix) && /^\d+$/.test(f.slice(prefix.length)))
    .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)));
  for (const old of backups.slice(KEPT_IMPORT_BACKUPS)) {
    console.debug(`[import] Deleting old backup ${old}`);
    fs.rmSync(path.join(dir, old));
  }
}

/** Removes a staged file and the journal files SQLite may have left beside it. */
function removeStaged(stagedPath: string): void {
  for (const f of [stagedPath, `${stagedPath}-wal`, `${stagedPath}-shm`, `${stagedPath}-journal`]) {
    fs.rmSync(f, { force: true });
  }
}

/**
 * Makes the migrated staged file what the live database must be, before it is vetted:
 *
 * - the rollback journal: a WAL-mode file would stay in WAL once live (`getDatabase` sets DELETE
 *   on open too - this makes the swapped file carry no `-wal` of its own);
 * - `metadata.rebuild_v1_done` set. `scripts/rebuild-db.js` runs at EVERY container start and
 *   empties people, relationships and associations once, on a database without that flag: it was
 *   the one-off "start from a blank base" of the v1 reconstruction. An import is the admin choosing
 *   the data Sky serves NOW, never a pre-v1 base to discard, so a file without the flag gets it
 *   here - else the next restart would silently wipe what the admin just imported.
 *   `check-db-integrity.js` refuses a file without it, so nothing can go live unmarked.
 */
function prepareStaged(stagedPath: string): void {
  const staged = new Database(stagedPath);
  try {
    staged.exec('PRAGMA journal_mode = DELETE');
    const marked = staged
      .prepare(
        "INSERT OR IGNORE INTO metadata (key, value) VALUES ('rebuild_v1_done', datetime('now'))"
      )
      .run();
    if (marked.changes > 0) {
      console.warn(
        '[import] The uploaded file had no rebuild_v1_done mark: set, so a restart keeps its data'
      );
    }
  } finally {
    staged.close(true);
  }
}

/**
 * Replaces the whole database with `bytes`, a file nobody vouches for. It is written NEXT to the
 * live one and migrated, prepared and vetted there, so a request served meanwhile still reads the
 * live database and a refused file never becomes it.
 *
 * Only a vetted file is swapped in, and the swap never leaves `sky.db` missing - a missing file is
 * an empty site. The handle is closed, the backup is a hard LINK to the live file (the live path
 * never moves), then ONE atomic rename puts the staged file over the live path. If that rename
 * throws, the live file is still in place, untouched.
 */
export async function importDatabaseFile(bytes: Uint8Array): Promise<ImportOutcome> {
  const stamp = Date.now();
  const stagedPath = `${DB_PATH}.import-${stamp}`;
  try {
    console.debug('[import] Staging the uploaded database');
    fs.writeFileSync(stagedPath, bytes);

    try {
      for (const script of MIGRATION_SCRIPTS) {
        await execFileAsync(process.execPath, [script, stagedPath]);
      }
      prepareStaged(stagedPath);
      await execFileAsync(process.execPath, [INTEGRITY_SCRIPT, stagedPath]);
      console.debug('[import] Migrations and integrity check passed');
    } catch (vettingError) {
      console.error(
        '[import] Migration or integrity check failed; the live database is unchanged:',
        vettingError
      );
      return { imported: false, reason: 'invalid' };
    }

    // The swap: no await from here to the rename, so no request can open the database in between.
    // The handle is closed first - it points at the inode being replaced - and a properly closed
    // database in the rollback journal leaves no `-wal`. One still there belongs to something else
    // holding the file, and putting a new file under it would let SQLite replay it into the new one.
    closeDatabase();
    if (fs.existsSync(`${DB_PATH}-wal`)) {
      console.error(`[import] ${DB_PATH}-wal remains after the close: the swap is refused`);
      return { imported: false, reason: 'stray_wal' };
    }
    const backupPath = `${DB_PATH}.backup-${stamp}`;
    fs.linkSync(DB_PATH, backupPath);
    try {
      fs.renameSync(stagedPath, DB_PATH);
    } catch (swapError) {
      // The live file never moved. The link goes: left, it would share the inode the live database
      // keeps writing, a "backup" that silently tracks the live file.
      try {
        fs.rmSync(backupPath, { force: true });
      } catch (unlinkError) {
        console.error(`[import] The link ${backupPath} could not be removed:`, unlinkError);
      }
      throw swapError;
    }
    console.debug('[import] Imported database swapped in');
    try {
      pruneBackups();
    } catch (pruneError) {
      // The import itself succeeded; a backup left over is disk, not a failed import.
      console.error('[import] Pruning old backups failed:', pruneError);
    }
    return { imported: true };
  } finally {
    // Whatever happened, `sky.db` is the live database: the staged file and its journals are no
    // one's. After a swap the staged path is gone and only its journals could remain.
    removeStaged(stagedPath);
  }
}
