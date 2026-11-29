import type { RequestHandler } from './$types';
import fs from 'fs';
import path from 'path';
import { DB_PATH, closeDatabase, recalculatePositions } from '#lib/server/database.js';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/** Replaced databases kept next to the live one, newest first; older ones are deleted. */
export const KEPT_IMPORT_BACKUPS = 3;

/** The scripts that bring an uploaded file to the schema the code expects, then vet it, in order. */
const VETTING_SCRIPTS = [
  'scripts/migrate-auth.js',
  'scripts/migrate-drop-dead-schema.js',
  'scripts/check-db-integrity.js',
];

/**
 * Deletes all but the {@link KEPT_IMPORT_BACKUPS} newest `<db>.backup-<epoch ms>` files. A backup
 * is how an admin undoes an import by hand (the import replaces EVERYTHING); a handful covers a bad
 * import noticed late, and an unbounded pile only fills the disk.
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

/**
 * Replaces the whole database with an uploaded file, which nobody vouches for. The file is written
 * NEXT to the live one and migrated and vetted there, so a request served meanwhile still reads the
 * live database and a refused file never becomes it. Only a vetted file is swapped in, by two
 * renames after the open handle is closed: the live file becomes the backup, the staged file
 * becomes the live one. A refused file is deleted and nothing else changes.
 */
export const POST: RequestHandler = async ({ request, locals }) => {
  // Check admin authorization
  if (locals.user?.role !== 'admin') {
    return new Response('Unauthorized', { status: 403 });
  }

  const stamp = Date.now();
  const stagedPath = `${DB_PATH}.import-${stamp}`;
  try {
    const formData = await request.formData();
    const file = formData.get('database') as File;

    if (!file) {
      return new Response('No file provided', { status: 400 });
    }

    console.debug('[import] Staging the uploaded database');
    fs.writeFileSync(stagedPath, Buffer.from(await file.arrayBuffer()));

    // Bring the staged file up to the schema the code expects, THEN verify it. An import that
    // cannot be migrated or that breaks an invariant is a failed import: the live database was
    // never touched, so there is nothing to restore.
    try {
      for (const script of VETTING_SCRIPTS) {
        await execFileAsync(process.execPath, [script, stagedPath]);
      }
      console.debug('[import] Migrations and integrity check passed');
    } catch (migrationError) {
      console.error(
        '[import] Migration or integrity check failed; the live database is unchanged:',
        migrationError
      );
      fs.rmSync(stagedPath, { force: true });
      return new Response(JSON.stringify({ success: false, error: 'migration_failed' }), {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // The swap: no await from here to the second rename, so no request can open the database in
    // between. The handle is closed first - it points at the inode being replaced.
    closeDatabase();
    fs.renameSync(DB_PATH, `${DB_PATH}.backup-${stamp}`);
    fs.renameSync(stagedPath, DB_PATH);
    console.debug('[import] Imported database swapped in');
    pruneBackups();

    // Recompute star positions for the freshly imported graph: without this the
    // positions.json is stale and any person absent from it is invisible on the
    // map. Non-fatal (the client also scatters unpositioned nodes as a safety net).
    try {
      console.debug('Recalculating positions for imported database...');
      await recalculatePositions();
    } catch (positionError) {
      console.error('Position recompute error (non-fatal):', positionError);
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Import error:', error);
    fs.rmSync(stagedPath, { force: true });
    return new Response('Import failed', { status: 500 });
  }
};
