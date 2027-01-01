import { checkPromoPair, MAX_PROMO_GAP, type PromoWarningCode } from './promo';
import { Database } from 'bun:sqlite';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { randomUUID } from 'crypto';
import type { Person, JsonRelation, GraphDataFile } from '#lib/types/graph.js';
import {
  normalizeName,
  nameDistance,
  nameKey,
  levenshteinWithin,
  NAME_MATCH_MAX_DISTANCE,
  formatFirstName,
  formatLastName,
  personMatchScore,
} from '#lib/utils/format.js';
import { Coalescer } from '#lib/server/coalescer.js';
import { ONBOARDING_DDL } from '#lib/server/onboarding-schema.js';
import { layoutOffThread } from '#lib/server/positions-runner.js';
import { ficheRef, subRef } from '#lib/server/log-ref.js';
import { m } from '#lib/paraglide/messages.js';

const DB_PATH = path.join(process.cwd(), 'database', 'sky.db');
const SCHEMA_PATH = path.join(process.cwd(), 'database', 'schema.sql');

export { DB_PATH };

let db: Database | null = null;

function initializeSchema(database: Database): void {
  try {
    // Check if schema exists
    const tableCheck = database
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='people'")
      .get();

    if (!tableCheck) {
      console.debug('[Database] Initializing schema...');

      // schema.sql is the ONE schema. An inline copy lived here as a fallback and had
      // silently DIVERGED - it never carried the `bio` column schema.sql declared - so a
      // broken image produced a database missing columns the code queries, announced by
      // nothing louder than a debug line. A missing schema is a broken build, not a case
      // to recover from.
      if (!fs.existsSync(SCHEMA_PATH)) {
        throw new Error(
          `[Database] schema.sql not found at ${SCHEMA_PATH}; refusing to create a database from an unknown schema`
        );
      }
      database.exec(fs.readFileSync(SCHEMA_PATH, 'utf-8'));
      console.debug('[Database] Schema initialized from schema.sql');
    }
  } catch (error) {
    console.error('[Database] Failed to initialize schema:', error);
    throw error;
  }
}

/** A merge named a fiche that does not exist; thrown inside the merge's transaction. */
export class MergePersonNotFoundError extends Error {
  constructor(readonly personId: string) {
    super(`No fiche ${personId} to merge`);
    this.name = 'MergePersonNotFoundError';
  }
}

/** The production database file is missing: refusing to create an empty one in its place. */
export class MissingDatabaseError extends Error {
  constructor(dbPath: string) {
    super(`${dbPath} is missing; refusing to create an empty database in production`);
    this.name = 'MissingDatabaseError';
  }
}

/**
 * Drop the process-wide handle so the next `getDatabase()` reopens the file.
 *
 * Needed by the admin import, which REPLACES `sky.db` on disk: an open handle
 * keeps pointing at the old inode, so every later query would answer from the
 * database the admin just replaced, with nothing to show for it.
 *
 * `close(true)`, not `close()`: the default is SQLite's DEFERRED close, which keeps the file open
 * for as long as a cached prepared statement lives - every `prepare` here caches one - so the
 * "closed" handle still held the old file (on Windows the import's rename failed with EBUSY on it).
 */
export function closeDatabase(): void {
  if (db) {
    console.debug('[Database] Closing the handle on', DB_PATH);
    try {
      db.close(true);
    } finally {
      // Even a close that throws leaves no dead handle for the next call to reuse.
      db = null;
    }
  }
}

export function getDatabase(): Database {
  if (!db) {
    // Ensure database directory exists
    const dbDir = path.dirname(DB_PATH);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }

    // In production the database is created by `scripts/init-db.js`, which the container runs
    // before the server (Dockerfile CMD, `start:prod`): a file missing HERE was lost, and opening
    // would create an EMPTY database and serve an empty site. Development and tests create it.
    if (process.env.NODE_ENV === 'production' && !fs.existsSync(DB_PATH)) {
      const missing = new MissingDatabaseError(DB_PATH);
      console.error(`[Database] ${missing.message}`);
      throw missing;
    }

    // The handle is published only once every step below has run: a step that throws must not
    // leave a half-initialised handle that every later call would reuse as if it were ready.
    const opened = new Database(DB_PATH);
    try {
      opened.exec('PRAGMA foreign_keys = ON');
      // Sky runs the rollback journal, never WAL: a file that arrived in WAL mode (an old import)
      // would keep a `-wal` beside the live file while open, and the import's swap refuses one.
      opened.exec('PRAGMA journal_mode = DELETE');

      // Initialize schema if needed
      initializeSchema(opened);

      // Merge suggestions the admin chose to ignore (canonical a_id < b_id).
      // Created lazily here so no separate migration is required.
      opened.exec(
        `CREATE TABLE IF NOT EXISTS ignored_merge_pairs (
           a_id TEXT NOT NULL,
           b_id TEXT NOT NULL,
           PRIMARY KEY (a_id, b_id)
         )`
      );

      // Who merged which fiche into which, and when: the removed fiche is gone after a merge, so
      // this row is the only record that it existed and of the admin who decided. Created lazily
      // like the table above. Ids only - no name outlives the fiche it belonged to.
      opened.exec(
        `CREATE TABLE IF NOT EXISTS merge_log (
           id INTEGER PRIMARY KEY,
           merged_by TEXT NOT NULL,
           removed_id TEXT NOT NULL,
           kept_id TEXT NOT NULL,
           merged_at TEXT NOT NULL DEFAULT (datetime('now'))
         )`
      );

      // Additive, idempotent: the administration list pages through people in this order.
      opened.exec(PEOPLE_NAME_ORDER_INDEX_SQL);

      markHandoffSessions(opened);

      // The first-login wizard's state, one row per account (docs/wiki/onboarding.md); created
      // lazily like the tables above, and the row dies with its person.
      opened.exec(ONBOARDING_DDL);

      ensureOneLinkPerPair(opened);
    } catch (error) {
      console.error(
        '[Database] Opening failed; the handle is closed, the next call retries:',
        error
      );
      opened.close(true);
      throw error;
    }
    db = opened;
  }
  return db;
}

/** Keyset order of the administration list; `schema.sql` carries the same statement. */
const PEOPLE_NAME_ORDER_INDEX_SQL =
  'CREATE INDEX IF NOT EXISTS idx_people_name_order ON people(last_name, first_name, id)';

/** The unique index that makes "one link per (source, target) pair, whatever its type" structural. */
export const RELATIONSHIP_PAIR_INDEX = 'idx_relationships_pair';

/**
 * The rule `addParrainage` keeps (`edgeExists`) - one link per pair of fiches, of ANY type - made
 * a constraint on a database made before it: `UNIQUE(source_id, target_id, type)` let a parrainage
 * and an adoption join the same two fiches, and the person sheet threw `each_key_duplicate` on such
 * a pair (2026-11-29). Additive and idempotent like the migrations above; `schema.sql` carries the
 * index for a new database.
 *
 * A database that still holds such a pair cannot take the index. Creating it would throw and take
 * the whole app down for one bad row, so the index waits: each pair is logged as an error naming
 * its link rows and types (row ids, never a fiche id - that is a name slug or a subject), and the
 * next start retries once the rows are repaired. `check-db-integrity.js` refuses such a file at
 * import.
 *
 * @returns true when the index is in place
 */
export function ensureOneLinkPerPair(database: Database): boolean {
  const present = database
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(RELATIONSHIP_PAIR_INDEX);
  if (present) return true;
  const pairs = database
    .prepare(
      `SELECT group_concat(id) AS ids, group_concat(type) AS types FROM relationships
       GROUP BY source_id, target_id HAVING COUNT(*) > 1`
    )
    .all() as { ids: string; types: string }[];
  if (pairs.length > 0) {
    for (const pair of pairs) {
      console.error(
        `[Database] relationships rows ${pair.ids} (${pair.types}) link the same two fiches: ${RELATIONSHIP_PAIR_INDEX} not created until one is removed`
      );
    }
    return false;
  }
  database.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ${RELATIONSHIP_PAIR_INDEX} ON relationships(source_id, target_id)`
  );
  console.log(`[Database] ${RELATIONSHIP_PAIR_INDEX} created`);
  return true;
}

/**
 * The Canari sign-in handoff (2026-11) on a database made before it: `sessions` gains
 * `via_handoff`, the mark of a session a handoff opened, and the single-use ledger
 * `handoff_redemptions` appears. Both additive and idempotent, like the two tables above; every
 * session that exists before is an ordinary one (MiConnect opened it), hence the default 0.
 * `schema.sql` carries both for a new database.
 */
function markHandoffSessions(database: Database): void {
  const columns = (database.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(
    (c) => c.name
  );
  if (!columns.includes('via_handoff')) {
    database.exec('ALTER TABLE sessions ADD COLUMN via_handoff INTEGER NOT NULL DEFAULT 0');
    console.log('[Database] sessions.via_handoff added');
  }
  database.exec(
    `CREATE TABLE IF NOT EXISTS handoff_redemptions (
       jti TEXT PRIMARY KEY,
       sub TEXT NOT NULL,
       exp INTEGER NOT NULL,
       redeemed_at INTEGER NOT NULL
     )`
  );
}

/**
 * A consistent copy of the database for the admin export, WITHOUT anything that would let its
 * holder sign in as somebody: `sessions` (live tokens) and `pending_links` (an identity awaiting a
 * choice) are emptied. The copy is VACUUMed after the delete, because a deleted row's bytes stay in
 * the file's free pages until the file is rewritten - emptying the table alone would still leave
 * the tokens readable in the download.
 */
export function exportDatabaseWithoutSessions(): Buffer {
  console.debug('[Database] Exporting a copy without sessions');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-export-'));
  const copyPath = path.join(dir, 'export.db');
  try {
    getDatabase().exec(`VACUUM INTO '${copyPath.replace(/'/g, "''")}'`);
    const copy = new Database(copyPath);
    try {
      copy.exec('DELETE FROM sessions; DELETE FROM pending_links;');
      copy.exec('VACUUM');
    } finally {
      copy.close();
    }
    return fs.readFileSync(copyPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================
// PEOPLE OPERATIONS
// ============================================

export interface PersonRow {
  id: string;
  first_name: string;
  last_name: string;
  level: number | null;
  created_at: string;
  updated_at: string;
}

export function getAllPeople(): Person[] {
  const database = getDatabase();
  const stmt = database.prepare(`
		SELECT id, first_name, last_name, level
		FROM people
		ORDER BY last_name, first_name
	`);

  const rows = stmt.all() as PersonRow[];

  return rows.map((row) => ({
    id: row.id,
    level: row.level,
    prenom: row.first_name,
    nom: row.last_name,
  }));
}

export function getPersonById(id: string): Person | null {
  const database = getDatabase();
  const stmt = database.prepare(`
		SELECT id, first_name, last_name, level
		FROM people
		WHERE id = ?
	`);

  const row = stmt.get(id) as PersonRow | null;
  if (!row) {
    return null;
  }

  const person: Person = {
    id: row.id,
    level: row.level,
    prenom: row.first_name,
    nom: row.last_name,
  };

  return person;
}

/**
 * Search people by free text. A 4-digit query matches a promotion year;
 * otherwise a tolerant in-memory scan ranks people by name (substring,
 * nom/prenom inversion and typo edit-distance via personMatchScore). The scan
 * replaces the former FTS5 MATCH, which returned nothing whenever the FTS index
 * was stale/unpopulated (e.g. after a database rebuild) - the source of the
 * add-a-relative search always coming back empty.
 */
export function searchPeople(query: string): Person[] {
  const database = getDatabase();
  const q = query.trim();

  // Year query (4 digits) -> match by promotion.
  if (/^\d{4}$/.test(q)) {
    const rows = database
      .prepare('SELECT id FROM people WHERE level = ? LIMIT 50')
      .all(parseInt(q)) as { id: string }[];
    return rows.map((row) => getPersonById(row.id)).filter((p): p is Person => p !== null);
  }

  const rows = database.prepare('SELECT id, first_name, last_name, level FROM people').all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
  }[];

  return rows
    .map((r) => ({
      id: r.id,
      score: personMatchScore(r.last_name, r.first_name, r.level, q),
    }))
    .filter((c) => c.score !== null)
    .sort((a, b) => (a.score as number) - (b.score as number))
    .slice(0, 50)
    .map((c) => getPersonById(c.id))
    .filter((p): p is Person => p !== null);
}

export function createPerson(person: Omit<Person, 'id'> & { id?: string }): string {
  const database = getDatabase();

  const id =
    person.id ||
    `${person.prenom}.${person.nom}`
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9.]/g, '');

  const stmt = database.prepare(`
		INSERT INTO people (id, first_name, last_name, level)
		VALUES (?, ?, ?, ?)
	`);

  stmt.run(id, person.prenom, person.nom, person.level || null);

  return id;
}

export function updatePerson(id: string, updates: Partial<Person>): boolean {
  const database = getDatabase();

  const stmt = database.prepare(`
		UPDATE people
		SET 
			first_name = COALESCE(?, first_name),
			last_name = COALESCE(?, last_name),
			level = COALESCE(?, level),
			updated_at = CURRENT_TIMESTAMP
		WHERE id = ?
	`);

  const result = stmt.run(updates.prenom || null, updates.nom || null, updates.level || null, id);

  return result.changes > 0;
}

export function deletePerson(id: string): boolean {
  const database = getDatabase();
  const stmt = database.prepare('DELETE FROM people WHERE id = ?');
  const result = stmt.run(id);
  return result.changes > 0;
}

/** Which of two links on one pair a merge keeps: the official parrainage outranks an adoption. */
const LINK_RANK: Record<string, number> = { parrainage: 2, adoption: 1 };

/**
 * The link-moving half of {@link mergePeople}, inside its transaction. Decides from the rows, never
 * from a constraint violation: the `UNIQUE(source_id, target_id, type)` of the table is weaker than
 * the one-link-per-pair rule, so catching its error let a second link of another type through.
 *
 * When a moved link lands on a pair that already holds one (the survivor's, or an earlier row of the
 * removed fiche - a legacy double), ONE survives, by an explicit rule rather than by whichever row
 * came first: the parrainage outranks the adoption, whichever fiche held it; at equal rank the row
 * already there (the survivor's) stays. Rows are read in `id` order, so the outcome is the same on
 * every run. A link between the two fiches would become a self-link and goes.
 */
function moveLinksOnMerge(database: Database, sourceId: string, targetId: string): void {
  const links = database
    .prepare(
      'SELECT id, source_id, target_id, type FROM relationships WHERE source_id = ? OR target_id = ? ORDER BY id'
    )
    .all(sourceId, sourceId) as {
    id: number;
    source_id: string;
    target_id: string;
    type: string;
  }[];
  const heldOn = database.prepare(
    'SELECT id, type FROM relationships WHERE source_id = ? AND target_id = ? AND id != ?'
  );
  const move = database.prepare(
    'UPDATE relationships SET source_id = ?, target_id = ? WHERE id = ?'
  );
  const drop = database.prepare('DELETE FROM relationships WHERE id = ?');
  const rank = (type: string): number => LINK_RANK[type] ?? 0;
  for (const link of links) {
    const from = link.source_id === sourceId ? targetId : link.source_id;
    const to = link.target_id === sourceId ? targetId : link.target_id;
    if (from === to) {
      console.warn(
        `[Database] Merge dropped a ${link.type} link between the two fiches (a self-loop otherwise)`
      );
      drop.run(link.id);
      continue;
    }
    const held = heldOn.get(from, to, link.id) as { id: number; type: string } | null;
    const direction = link.target_id === sourceId ? 'incoming' : 'outgoing';
    if (held && rank(link.type) > rank(held.type)) {
      console.warn(
        `[Database] Merge dropped a duplicate ${direction} ${held.type} link: row ${link.id} (${link.type}) outranks row ${held.id} (${held.type}) on that pair`
      );
      drop.run(held.id);
      move.run(from, to, link.id);
    } else if (held) {
      console.warn(
        `[Database] Merge dropped a duplicate ${direction} ${link.type} link: row ${held.id} (${held.type}) holds that pair over row ${link.id} (${link.type})`
      );
      drop.run(link.id);
    } else {
      move.run(from, to, link.id);
    }
  }
}

/**
 * Merge `sourceId` into `targetId`: move every relation and club row onto
 * the survivor, then delete the source. When `survivorIdentity` is given, the
 * survivor's display identity (nom/prenom/promo) is overwritten with the chosen
 * values - this is how the admin keeps one fiche's data over the other when they
 * differ. The survivor's `id` is never changed (it is a stable PK referenced by
 * relations), only its display columns. Omit `survivorIdentity` to keep the
 * survivor's own values unchanged (silent survivor-wins).
 *
 * `mergedBy` is the `people.id` of the admin who decided: the merge and its `merge_log` row are
 * one transaction, so no merge exists without the record of who made it - and no record without a
 * merge: a fiche that does not exist throws {@link MergePersonNotFoundError} and nothing is written.
 */
export function mergePeople(
  sourceId: string,
  targetId: string,
  survivorIdentity: { prenom: string; nom: string; level: number | null } | undefined,
  mergedBy: string
): void {
  const database = getDatabase();

  database.transaction(() => {
    if (!database.prepare('SELECT 1 FROM people WHERE id = ?').get(targetId)) {
      throw new MergePersonNotFoundError(targetId);
    }

    // 1-2. Move every link of the removed fiche onto the survivor. A link the survivor ALREADY
    // holds with the same person - of ANY type, the invariant `addParrainage` enforces with
    // `edgeExists` - is dropped rather than moved: two fiches of one person are often linked to the
    // same godparent once each, and a parrainage moved next to an existing adoption would leave the
    // pair twice in the graph (the person sheet threw `each_key_duplicate` on such a pair). A link
    // between the two fiches themselves would become a self-link and is dropped too.
    moveLinksOnMerge(database, sourceId, targetId);

    // 2b. Move the source's club rows: `associations` cascades on the person's deletion, so a
    // merge that did not move them lost them (D53 of Canari's alumni merge). `associations` has no
    // unique key, so a club the survivor already lists (same name, case and spacing aside) is
    // dropped from the source first - two fiches in the BDE are one person in the BDE once.
    const sameClub = database
      .prepare(
        `DELETE FROM associations WHERE person_id = ?1 AND lower(trim(name)) IN
           (SELECT lower(trim(name)) FROM associations WHERE person_id = ?2)`
      )
      .run(sourceId, targetId);
    if (sameClub.changes > 0) {
      console.warn(
        `[Database] Merge dropped ${sameClub.changes} club row(s) the survivor already lists`
      );
    }
    database
      .prepare('UPDATE associations SET person_id = ? WHERE person_id = ?')
      .run(targetId, sourceId);

    // 2c. The source's wizard state goes with it, explicitly: the cascade would delete it too, but
    // a row removed by a cascade is counted by `changes`, and the check below wants exactly one.
    database.prepare('DELETE FROM onboarding WHERE person_id = ?').run(sourceId);

    // 3. Delete the source person. Exactly one fiche goes, or the whole merge rolls back: a
    // log row for a fiche that never existed would be a record of nothing.
    const removed = database.prepare('DELETE FROM people WHERE id = ?').run(sourceId);
    if (removed.changes !== 1) {
      throw new MergePersonNotFoundError(sourceId);
    }
    const logged = database
      .prepare('INSERT INTO merge_log (merged_by, removed_id, kept_id) VALUES (?, ?, ?)')
      .run(mergedBy, sourceId, targetId);
    // The row's id, not the fiches': an id is a name slug or a MiConnect subject, and the row
    // already says which fiches it joined.
    console.debug(`[Database] Merge recorded as merge_log row ${logged.lastInsertRowid}`);

    // A merge moves links the add path checked one by one, without re-checking them together: the
    // survivor may now hold more godparents of a type than the rules allow, or sit on a cycle. The
    // merge keeps them (deleting a person's link is the admin's call) and says so, in one line.
    reportBrokenGraphRules(targetId);

    // 4. Apply the chosen identity to the survivor (only when resolving a
    // conflict). Re-format to keep the "NOM"/"Prenom" display convention.
    if (survivorIdentity) {
      database
        .prepare('UPDATE people SET last_name = ?, first_name = ?, level = ? WHERE id = ?')
        .run(
          formatLastName(survivorIdentity.nom),
          formatFirstName(survivorIdentity.prenom),
          survivorIdentity.level,
          targetId
        );
    }
  })();
}

/**
 * After a merge, count the graph rules the survivor `personId` now breaks - a type with more than
 * {@link MAX_PARRAINS} godparents or {@link MAX_FILLOTS} godchildren, a cycle through it - and log them in ONE warn line (counts only,
 * no fiche id: an id is a name slug or a subject). Returns the count.
 */
function reportBrokenGraphRules(personId: string): number {
  const database = getDatabase();
  const overMax = (
    database
      .prepare('SELECT type, COUNT(*) AS n FROM relationships WHERE target_id = ? GROUP BY type')
      .all(personId) as { type: string; n: number }[]
  ).filter((r) => isRelationKind(r.type) && r.n > MAX_PARRAINS[r.type]).length;
  const overFillots = (
    database
      .prepare('SELECT type, COUNT(*) AS n FROM relationships WHERE source_id = ? GROUP BY type')
      .all(personId) as { type: string; n: number }[]
  ).filter((r) => isRelationKind(r.type) && r.n > MAX_FILLOTS[r.type]).length;
  const children = database
    .prepare('SELECT target_id FROM relationships WHERE source_id = ?')
    .all(personId) as { target_id: string }[];
  const cycle = children.some((c) => canReach(c.target_id, personId)) ? 1 : 0;
  const broken = overMax + overFillots + cycle;
  if (broken > 0) {
    console.warn(
      `[Database] Merge left ${broken} broken graph rule(s) on the survivor: ` +
        `types over the godparent maximum=${overMax}, over the godchild maximum=${overFillots}, cycle=${cycle}`
    );
  }
  return broken;
}

/**
 * Give fiche `oldId` the id `newId`, and every row that names it - inside the caller's
 * transaction. The foreign keys have no `ON UPDATE CASCADE`, so they are deferred to the COMMIT
 * (`defer_foreign_keys`, reset by it) while the references follow. `merge_log` rows that name the
 * fiche follow it too: the log describes fiches, and this is the same fiche.
 */
function rekeyPerson(oldId: string, newId: string): void {
  const database = getDatabase();
  database.exec('PRAGMA defer_foreign_keys = ON');
  database.prepare('UPDATE people SET id = ? WHERE id = ?').run(newId, oldId);
  database.prepare('UPDATE relationships SET source_id = ? WHERE source_id = ?').run(newId, oldId);
  database.prepare('UPDATE relationships SET target_id = ? WHERE target_id = ?').run(newId, oldId);
  database.prepare('UPDATE associations SET person_id = ? WHERE person_id = ?').run(newId, oldId);
  database.prepare('UPDATE sessions SET person_id = ? WHERE person_id = ?').run(newId, oldId);
  // The wizard's state belongs to the fiche: it follows the re-key (its foreign key has no ON UPDATE).
  database.prepare('UPDATE onboarding SET person_id = ? WHERE person_id = ?').run(newId, oldId);
  database.prepare('UPDATE people SET created_by = ? WHERE created_by = ?').run(newId, oldId);
  // The pair stays canonical (a_id < b_id).
  database
    .prepare(
      `INSERT OR IGNORE INTO ignored_merge_pairs (a_id, b_id)
       SELECT CASE WHEN other < ?1 THEN other ELSE ?1 END, CASE WHEN other < ?1 THEN ?1 ELSE other END
         FROM (SELECT CASE WHEN a_id = ?2 THEN b_id ELSE a_id END AS other
                 FROM ignored_merge_pairs WHERE a_id = ?2 OR b_id = ?2)`
    )
    .run(newId, oldId);
  database.prepare('DELETE FROM ignored_merge_pairs WHERE a_id = ?1 OR b_id = ?1').run(oldId);
  database.prepare('UPDATE merge_log SET removed_id = ? WHERE removed_id = ?').run(newId, oldId);
  database.prepare('UPDATE merge_log SET kept_id = ? WHERE kept_id = ?').run(newId, oldId);
  database.prepare('UPDATE merge_log SET merged_by = ? WHERE merged_by = ?').run(newId, oldId);
}

// ============================================
// ALUMNI MERGE (Canari D52-D54)
// ============================================

/** The reserved `merge_log.merged_by` of a merge Canari's Alumni merge asked for: no admin decided it. */
export const ALUMNI_MERGE_ACTOR = 'alumni-merge';

/** What Sky answers it did, in Canari's words (D53), plus `erased` for the `erase` mode. */
export type AlumniMergeOutcome = 'absent' | 'transferred' | 'merged' | 'erased';

/**
 * Every table of `sky.db`, by what an Alumni merge does to it. A table that names a person must be in
 * one of the first three lists; `tests/alumni-merge.bun.ts` walks the live schema and fails on a table
 * in none, so a new table is classified before it can be forgotten by a merge.
 */
export const ALUMNI_MERGE_TABLES = {
  /**
   * Moved onto the target (or kept on the record, which becomes the target's). `onboarding`
   * follows its fiche through `rekeyPerson`; when the duplicate's fiche is merged away, its row
   * goes with it by the cascade and the survivor keeps its own.
   */
  transferred: ['people', 'relationships', 'associations', 'onboarding'],
  /** Rows naming the duplicate are deleted. */
  erased: ['sessions', 'pending_links', 'handoff_redemptions', 'ignored_merge_pairs'],
  /** The record that a merge happened (`merge_log`, ids only): appended, its ids following a re-keyed fiche. */
  appended: ['merge_log'],
  /** Names no person. */
  unrelated: ['metadata', 'sqlite_sequence'],
} as const;

/** The result of {@link applyAlumniMerge}: the outcome, and the privilege it dropped, if any. */
export interface AlumniMergeResult {
  outcome: AlumniMergeOutcome;
  /** The duplicate's role when it was not carried onto the target (`admin`), else null. */
  droppedRole: string | null;
  /** Whether a fiche or a link changed: the star map's positions are then recomputed. */
  graphChanged: boolean;
}

/**
 * THE ALUMNI MERGE'S SKY HALF (Canari's profiles-and-access D52-D54), ONE transaction: the account
 * linked to the duplicate's subject `dup` is transferred to the target's subject `target` (absent in
 * the `erase` mode: the target was erased in Canari in the meantime), then
 * everything else naming the duplicate is erased.
 *
 * - No record under `dup` -> `absent`. This is also the answer of a retry after a success: the
 *   first call left no record under `dup`, so nothing is ever transferred twice (idempotence from
 *   the state, not from a ledger).
 * - `transfer`, no record under `target` -> the duplicate's record takes `target` as its `auth_sub`
 *   (the record IS the person, its graph and role stay): `transferred`.
 * - `transfer`, a record under `target` -> {@link mergePeople}(duplicate, target): its links and
 *   clubs move, the record goes, `merge_log` names {@link ALUMNI_MERGE_ACTOR}; the duplicate's role is
 *   NOT carried (a privilege belongs to the account it was granted to): `merged`.
 * - `erase` -> the duplicate's account is closed: a record with no link and no club is deleted, one
 *   in the graph becomes a placeholder again (`auth_sub`, `role`, `formation`, `last_login`
 *   cleared - the godparent links are other people's too): `erased`.
 *
 * In every case but `absent`, the duplicate's sessions, its pending link choices, its handoff
 * redemptions and (for a deleted record) its ignored merge pairs are deleted in the same transaction.
 */
export function applyAlumniMerge(
  input: { mode: 'transfer'; dup: string; target: string } | { mode: 'erase'; dup: string }
): AlumniMergeResult {
  const database = getDatabase();
  return database.transaction((): AlumniMergeResult => {
    const result = applyAlumniMergeRows(input);
    // A fiche still KEYED by the duplicate's subject but no longer linked to it (an admin cleared
    // its `auth_sub` earlier, or the target's key was taken): a placeholder, keyed by its name as
    // every placeholder is. Checked after every outcome, so a replay finds none - from the state.
    const stray = rekeyStraySubjectFiche(input.dup);
    return { ...result, graphChanged: result.outcome !== 'absent' || stray };
  })();
}

/**
 * Re-key fiche `id` to a `prenom.nom` slug ({@link generatePersonId}, which settles a collision with
 * `.promo` then `.idx`), inside the caller's transaction. Returns the new id.
 */
function rekeyToSlug(id: string): string {
  const named = getDatabase()
    .prepare('SELECT first_name, last_name, level FROM people WHERE id = ?')
    .get(id) as { first_name: string; last_name: string; level: number | null };
  const slug = generatePersonId(named.first_name, named.last_name, named.level);
  rekeyPerson(id, slug);
  return slug;
}

/** The step of {@link applyAlumniMerge} that re-keys a fiche still keyed by `dup`. */
function rekeyStraySubjectFiche(dup: string): boolean {
  const stray = getDatabase().prepare('SELECT 1 FROM people WHERE id = ?').get(dup);
  if (!stray) {
    return false;
  }
  rekeyToSlug(dup);
  console.warn(
    '[ALUMNI_MERGE] a fiche keyed by the duplicate subject and not linked to it was re-keyed to its name'
  );
  return true;
}

/** {@link applyAlumniMerge}'s writes on the duplicate's account, inside its transaction. */
function applyAlumniMergeRows(
  input: { mode: 'transfer'; dup: string; target: string } | { mode: 'erase'; dup: string }
): Omit<AlumniMergeResult, 'graphChanged'> {
  const { dup } = input;
  const database = getDatabase();
  {
    const duplicate = database
      .prepare('SELECT id, role FROM people WHERE auth_sub = ?')
      .get(dup) as { id: string; role: string } | null;
    if (!duplicate) {
      return { outcome: 'absent', droppedRole: null };
    }

    // What names the duplicate's SUBJECT goes whatever happens to its record.
    database.prepare('DELETE FROM sessions WHERE person_id = ?').run(duplicate.id);
    database.prepare('DELETE FROM pending_links WHERE sub = ?').run(dup);
    database.prepare('DELETE FROM handoff_redemptions WHERE sub = ?').run(dup);

    if (input.mode === 'erase') {
      const inGraph =
        countPersonRelations(duplicate.id) > 0 ||
        (
          database
            .prepare('SELECT COUNT(*) AS n FROM associations WHERE person_id = ?')
            .get(duplicate.id) as { n: number }
        ).n > 0;
      if (inGraph) {
        database
          .prepare(
            `UPDATE people SET auth_sub = NULL, role = 'user', formation = NULL, last_login = NULL,
               updated_at = CURRENT_TIMESTAMP WHERE id = ?`
          )
          .run(duplicate.id);
        // A placeholder is keyed by its name (`prenom.nom`), as every placeholder is: the subject
        // of an account that no longer exists does not stay as its key.
        if (duplicate.id === dup) {
          rekeyToSlug(dup);
        }
      } else {
        database
          .prepare('DELETE FROM ignored_merge_pairs WHERE a_id = ? OR b_id = ?')
          .run(duplicate.id, duplicate.id);
        database.prepare('DELETE FROM people WHERE id = ?').run(duplicate.id);
      }
      return { outcome: 'erased', droppedRole: duplicate.role === 'user' ? null : duplicate.role };
    }

    const { target } = input;
    const kept = database.prepare('SELECT id FROM people WHERE auth_sub = ?').get(target) as {
      id: string;
    } | null;
    if (!kept) {
      database
        .prepare('UPDATE people SET auth_sub = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(target, duplicate.id);
      // A record the duplicate's sign-in created is KEYED by its subject: it takes the target's,
      // as the target's own sign-in would have keyed it.
      if (duplicate.id === dup) {
        if (database.prepare('SELECT 1 FROM people WHERE id = ?').get(target)) {
          // Another fiche holds that key (one an admin unlinked from the target): the record is
          // keyed by its name instead - never left under the duplicate's subject.
          console.error(
            '[ALUMNI_MERGE] a fiche is already keyed by the target subject; the record is keyed by its name'
          );
          rekeyToSlug(dup);
        } else {
          rekeyPerson(dup, target);
        }
      }
      return { outcome: 'transferred', droppedRole: null };
    }

    database
      .prepare('DELETE FROM ignored_merge_pairs WHERE a_id = ? OR b_id = ?')
      .run(duplicate.id, duplicate.id);
    mergePeople(duplicate.id, kept.id, undefined, ALUMNI_MERGE_ACTOR);
    return { outcome: 'merged', droppedRole: duplicate.role === 'user' ? null : duplicate.role };
  }
}

// ============================================
// AUTH IDENTITY & SESSIONS
// ============================================

const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

function nowEpoch(): number {
  return Math.floor(Date.now() / 1000);
}

/** Identity resolved from the Authentik SSO (claims). */
export interface OidcIdentity {
  sub: string;
  firstName: string;
  lastName: string;
  level: number | null;
  formation: string | null;
  role: string;
}

/** A `people` record resolved for a session (server-side locals.user). */
export interface SessionPerson {
  id: string;
  prenom: string;
  nom: string;
  level: number | null;
  auth_sub: string | null;
  formation: string | null;
  role: string;
  /** The session was opened by a Canari handoff: it may browse and may change nothing. */
  viaHandoff: boolean;
}

/** The `people` record already linked to this Authentik sub, else null. */
export function getPersonIdByAuthSub(authSub: string): string | null {
  const database = getDatabase();
  const row = database.prepare('SELECT id FROM people WHERE auth_sub = ?').get(authSub) as {
    id: string;
  } | null;
  return row?.id ?? null;
}

/** A record eligible for linking (same last/first name, not yet linked). */
export interface MatchCandidate {
  id: string;
  firstName: string;
  lastName: string;
  level: number | null;
}

/**
 * Unlinked `people` records whose normalized last+first name match (the promo
 * does NOT filter here: it only breaks ties, cf. promoMatches). The comparison
 * runs in JS because SQLite does not strip accents.
 */
export function findUnlinkedCandidatesByName(
  lastName: string,
  firstName: string
): MatchCandidate[] {
  const database = getDatabase();
  const rows = database
    .prepare('SELECT id, first_name, last_name, level FROM people WHERE auth_sub IS NULL')
    .all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
  }[];

  const nLast = normalizeName(lastName);
  const nFirst = normalizeName(firstName);
  return rows
    .filter((r) => normalizeName(r.last_name) === nLast && normalizeName(r.first_name) === nFirst)
    .map((r) => ({
      id: r.id,
      firstName: r.first_name,
      lastName: r.last_name,
      level: r.level,
    }));
}

/**
 * Unlinked people whose last+first name RESEMBLE the given identity (edit
 * distance <= maxDistance, last/first inversion tolerated), sorted nearest
 * first. Used as a fallback when no exact match exists, to recover from a typo
 * between the SSO and the database without ever auto-linking (the user confirms
 * via /auth/link).
 */
export function findUnlinkedFuzzyByName(
  lastName: string,
  firstName: string,
  maxDistance: number = NAME_MATCH_MAX_DISTANCE
): MatchCandidate[] {
  const database = getDatabase();
  const rows = database
    .prepare('SELECT id, first_name, last_name, level FROM people WHERE auth_sub IS NULL')
    .all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
  }[];

  return rows
    .map((r) => ({
      row: r,
      distance: nameDistance(lastName, firstName, r.last_name, r.first_name),
    }))
    .filter((c) => c.distance <= maxDistance)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 8)
    .map((c) => ({
      id: c.row.id,
      firstName: c.row.first_name,
      lastName: c.row.last_name,
      level: c.row.level,
    }));
}

/**
 * Fiches to offer on the linking screen: the exact matches when they exist,
 * otherwise a fallback on resemblances (typos / inversion). Single source of
 * truth shared by the callback (which decides to show the screen) and the screen
 * itself (load + choice validation), so they never diverge.
 */
export function getLinkCandidates(lastName: string, firstName: string): MatchCandidate[] {
  const exact = findUnlinkedCandidatesByName(lastName, firstName);
  return exact.length > 0 ? exact : findUnlinkedFuzzyByName(lastName, firstName);
}

/**
 * True if the SSO promo matches the record. `level` IS the promotion, i.e. the
 * year of ENTRY: every SSO login overwrites it with the `promo` claim, so on a
 * linked record the two are the same number. The `promo + 3` tolerance exists
 * only for legacy hand-entered records that carry the graduation year instead
 * (an ICM entering in `promo` graduates in `promo + 3`).
 */
function promoMatches(level: number | null, promo: number | null): boolean {
  if (level === null || promo === null) {
    return false;
  }
  return level === promo || level === promo + 3;
}

/**
 * Link an existing record to an Authentik account and overwrite its identity
 * fields with the SSO values (MiConnect is source of truth: name/first
 * name/promo/formation are replaced whenever a value is provided, never
 * wiped when absent).
 */
export function linkPersonAuth(id: string, identity: OidcIdentity): void {
  const database = getDatabase();
  database
    .prepare(
      `UPDATE people SET
        auth_sub = ?,
        first_name = COALESCE(?, first_name),
        last_name = COALESCE(?, last_name),
        level = COALESCE(?, level),
        formation = COALESCE(?, formation),
        role = ?,
        last_login = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`
    )
    .run(
      identity.sub,
      identity.firstName || null,
      identity.lastName || null,
      identity.level,
      identity.formation,
      identity.role,
      nowEpoch(),
      id
    );
}

/** Refresh the identity fields of an already-linked record (on every SSO login). */
export function refreshPersonIdentity(id: string, identity: OidcIdentity): void {
  const database = getDatabase();
  database
    .prepare(
      `UPDATE people SET
        first_name = COALESCE(?, first_name),
        last_name = COALESCE(?, last_name),
        level = COALESCE(?, level),
        formation = COALESCE(?, formation),
        role = ?,
        last_login = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`
    )
    .run(
      identity.firstName || null,
      identity.lastName || null,
      identity.level,
      identity.formation,
      identity.role,
      nowEpoch(),
      id
    );
}

/** Create a new `people` record already linked to the Authentik account. */
export function createAuthedPerson(identity: OidcIdentity): string {
  const database = getDatabase();
  database
    .prepare(
      `INSERT INTO people
        (id, first_name, last_name, level, auth_sub, formation, role, last_login)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      identity.sub,
      identity.firstName,
      identity.lastName,
      identity.level,
      identity.sub,
      identity.formation,
      identity.role,
      nowEpoch()
    );
  return identity.sub;
}

/**
 * Result of resolving a login. `created` is true when a brand-new account record
 * was inserted (id = sub), so the caller can trigger a positions recompute to
 * place the new star on the map.
 */
export type LoginResolution =
  | { kind: 'linked'; personId: string; created: boolean }
  | { kind: 'choice'; candidates: MatchCandidate[] };

/**
 * Resolve an Authentik login:
 *   1. sub already linked -> refresh, link.
 *   2. 1 exact (last/first) candidate + matching promo -> auto-link.
 *   3. several exact candidates / doubt -> "choice" (selection screen).
 *   4. no exact candidate but FUZZY candidates (typo/inversion) -> "choice" for
 *      confirmation (never auto-link on a mere resemblance).
 *   5. no candidate at all -> create an account record (id = sub).
 */
export function resolveLogin(identity: OidcIdentity): LoginResolution {
  const existing = getPersonIdByAuthSub(identity.sub);
  if (existing) {
    refreshPersonIdentity(existing, identity);
    return { kind: 'linked', personId: existing, created: false };
  }

  const candidates = findUnlinkedCandidatesByName(identity.lastName, identity.firstName);
  const confident = candidates.filter((c) => promoMatches(c.level, identity.level));
  if (confident.length === 1) {
    linkPersonAuth(confident[0].id, identity);
    return { kind: 'linked', personId: confident[0].id, created: false };
  }
  if (candidates.length > 0) {
    return { kind: 'choice', candidates };
  }

  // No exact match: offer the RESEMBLING records (typo/inversion) for
  // confirmation instead of creating a duplicate.
  const fuzzy = findUnlinkedFuzzyByName(identity.lastName, identity.firstName);
  if (fuzzy.length > 0) {
    console.debug(`[Login] ${fuzzy.length} fuzzy candidate(s) for sub=${subRef(identity.sub)}`);
    return { kind: 'choice', candidates: fuzzy };
  }

  // A LINKED fiche of the same person (name accent- and case-insensitive, same promo) under another
  // sub is never claimed - the sub is the identity - but the new fiche is a duplicate of it, and only
  // an admin merge can tell which survives. Said here, where it is born, not found by hand later.
  const linkedNamesakes = findPeopleByName(identity.lastName, identity.firstName).filter(
    (c) => c.linked && promoMatches(c.level, identity.level)
  );
  if (linkedNamesakes.length > 0) {
    console.warn(
      `[Login] a new fiche duplicates ${linkedNamesakes.length} linked fiche(s) of the same name and promo: an admin merge is owed`
    );
  }

  return {
    kind: 'linked',
    personId: createAuthedPerson(identity),
    created: true,
  };
}

/** A record's auth_sub (the MiGallery photo key), else null. */
export function getPersonAuthSub(id: string): string | null {
  const database = getDatabase();
  const row = database.prepare('SELECT auth_sub FROM people WHERE id = ?').get(id) as {
    auth_sub: string | null;
  } | null;
  return row?.auth_sub ?? null;
}

/**
 * Role stored in the database for an Authentik account, else null (sub not
 * linked). Lets login never demote an admin promoted in the DB: the
 * SKY_ADMIN_SUBS env only bootstraps; the database stays the source of truth.
 */
export function getPersonRoleByAuthSub(authSub: string): string | null {
  const row = getDatabase().prepare('SELECT role FROM people WHERE auth_sub = ?').get(authSub) as {
    role: string;
  } | null;
  return row?.role ?? null;
}

/** Set a record's role (admin management; the database is the source of truth). */
export function setPersonRole(id: string, role: 'user' | 'admin'): boolean {
  console.debug(`[Admin] setPersonRole id=${ficheRef(id)} role=${role}`);
  return (
    getDatabase()
      .prepare('UPDATE people SET role = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(role, id).changes > 0
  );
}

/**
 * Unlink a record from its Authentik account: the record becomes a placeholder
 * again (auth_sub NULL, role 'user') and its sessions are revoked. The graph and
 * the godparent links are kept.
 */
export function unlinkPersonAuth(id: string): boolean {
  console.debug(`[Admin] unlinkPersonAuth id=${ficheRef(id)}`);
  const database = getDatabase();
  const tx = database.transaction(() => {
    database.prepare('DELETE FROM sessions WHERE person_id = ?').run(id);
    return database
      .prepare(
        `UPDATE people SET auth_sub = NULL, role = 'user',
           updated_at = CURRENT_TIMESTAMP WHERE id = ?`
      )
      .run(id);
  });
  return tx().changes > 0;
}

/**
 * Self-service correction: move the signed-in user's account from its current
 * record to ANOTHER unlinked record (recovering from a wrong auto-link or a
 * homonym). The old record becomes a placeholder again WITHOUT losing its graph;
 * the target record inherits the account identity (sub, name, promo, role) and the
 * current session token is repointed so the user stays logged in. Returns false
 * if the current record is not linked, or the target is the same/missing/already
 * linked.
 */
export function relinkSelf(currentId: string, targetId: string, sessionToken: string): boolean {
  if (currentId === targetId) {
    return false;
  }
  console.debug(`[Account] relinkSelf ${ficheRef(currentId)} -> ${ficheRef(targetId)}`);
  const database = getDatabase();
  return database.transaction(() => {
    const current = database
      .prepare(
        `SELECT auth_sub, first_name, last_name, level, formation, role
         FROM people WHERE id = ?`
      )
      .get(currentId) as {
      auth_sub: string | null;
      first_name: string;
      last_name: string;
      level: number | null;
      formation: string | null;
      role: string;
    } | null;
    if (!current || current.auth_sub === null) {
      return false;
    }
    const target = database.prepare('SELECT auth_sub FROM people WHERE id = ?').get(targetId) as {
      auth_sub: string | null;
    } | null;
    if (!target || target.auth_sub !== null) {
      return false;
    }

    // Detach the old record first (auth_sub is UNIQUE: free the value before
    // reassigning it to the target), keeping its graph edges.
    database
      .prepare(
        `UPDATE people SET auth_sub = NULL, role = 'user',
           updated_at = CURRENT_TIMESTAMP WHERE id = ?`
      )
      .run(currentId);

    // The target inherits the account identity (SSO is source of truth for name/promo).
    database
      .prepare(
        `UPDATE people SET
           auth_sub = ?, first_name = ?, last_name = ?, level = ?,
           formation = ?, role = ?, last_login = ?,
           updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      )
      .run(
        current.auth_sub,
        current.first_name,
        current.last_name,
        current.level,
        current.formation,
        current.role,
        nowEpoch(),
        targetId
      );

    // Repoint the active session so the user stays logged in on the new record.
    database
      .prepare('UPDATE sessions SET person_id = ? WHERE token = ?')
      .run(targetId, sessionToken);
    return true;
  })();
}

/**
 * Unlinked records (placeholders), for the self-service correction screen where
 * the user picks the record to attach their account to. Sorted by name for
 * tolerant client-side filtering.
 */
export function getUnlinkedPeople(): {
  id: string;
  prenom: string;
  nom: string;
  level: number | null;
}[] {
  const rows = getDatabase()
    .prepare(
      `SELECT id, first_name, last_name, level FROM people
       WHERE auth_sub IS NULL ORDER BY last_name, first_name`
    )
    .all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    prenom: r.first_name,
    nom: r.last_name,
    level: r.level,
  }));
}

/** A record enriched for administration (role + account link state). */
export interface AdminPersonRow {
  id: string;
  prenom: string;
  nom: string;
  level: number | null;
  role: string;
  linked: boolean;
  auth_sub: string | null;
  formation: string | null;
}

/** One page of the administration list, and what the client needs to ask for the next. */
export interface AdminPeoplePage {
  people: AdminPersonRow[];
  /** Everyone in the table, whatever the filter. */
  total: number;
  /** People matching the filter (equal to `total` without one). Only counted on the first page. */
  matched: number | null;
  /** Opaque; pass it back as `after` for the next page. `null` at the end. */
  nextCursor: string | null;
}

/** Page size bounds: the default keeps a page light, the cap keeps a hostile `limit` harmless. */
export const ADMIN_PEOPLE_PAGE_DEFAULT = 100;
export const ADMIN_PEOPLE_PAGE_MAX = 500;

/** Thrown for a cursor this server did not issue. */
export class InvalidCursorError extends Error {}

interface AdminCursor {
  l: string;
  f: string;
  i: string;
}

function encodeCursor(row: { last_name: string; first_name: string; id: string }): string {
  const c: AdminCursor = { l: row.last_name, f: row.first_name, i: row.id };
  return Buffer.from(JSON.stringify(c)).toString('base64url');
}

function decodeCursor(raw: string): AdminCursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<AdminCursor>;
    if (typeof c.l === 'string' && typeof c.f === 'string' && typeof c.i === 'string') {
      return { l: c.l, f: c.f, i: c.i };
    }
  } catch {
    // fall through: a malformed cursor is a client error, reported below
  }
  throw new InvalidCursorError('invalid cursor');
}

/** The administration search: name, id or promo contains the term, case-insensitively. */
function adminMatches(
  r: { first_name: string; last_name: string; id: string; level: number | null },
  term: string
): boolean {
  if (!term) return true;
  return (
    `${r.first_name} ${r.last_name}`.toLowerCase().includes(term) ||
    r.id.toLowerCase().includes(term) ||
    (r.level?.toString() ?? '').includes(term)
  );
}

type AdminRaw = {
  id: string;
  first_name: string;
  last_name: string;
  level: number | null;
  role: string;
  auth_sub: string | null;
  formation: string | null;
};

/**
 * One keyset page of the administration list, ordered (last_name, first_name, id) straight off
 * `idx_people_name_order`. Cost is bounded by the page, not the roster: the cursor seeks, it never
 * skips rows. A search term is matched in JS (SQLite's LIKE folds ASCII case only, and names carry
 * accents) while walking the same index in order and stopping at the page's end, so the payload and
 * the memory stay one page whatever the roster; only the first page of a search pays one full walk,
 * to count `matched`.
 */
export function listPeopleAdmin(
  options: { search?: string; limit?: number; after?: string | null } = {}
): AdminPeoplePage {
  const database = getDatabase();
  const asked = Number.isFinite(options.limit) ? Math.trunc(options.limit as number) : NaN;
  const limit = Math.min(
    Math.max(1, Number.isNaN(asked) ? ADMIN_PEOPLE_PAGE_DEFAULT : asked),
    ADMIN_PEOPLE_PAGE_MAX
  );
  const term = (options.search ?? '').toLowerCase().trim();
  const cursor = options.after ? decodeCursor(options.after) : null;

  const columns = 'id, first_name, last_name, level, role, auth_sub, formation';
  const statement = cursor
    ? database.prepare(
        `SELECT ${columns} FROM people
         WHERE (last_name, first_name, id) > (?, ?, ?)
         ORDER BY last_name, first_name, id`
      )
    : database.prepare(`SELECT ${columns} FROM people ORDER BY last_name, first_name, id`);
  const rows = (
    cursor ? statement.iterate(cursor.l, cursor.f, cursor.i) : statement.iterate()
  ) as IterableIterator<AdminRaw>;

  const page: AdminRaw[] = [];
  let more = false;
  let matched = 0;
  for (const row of rows) {
    if (!adminMatches(row, term)) continue;
    if (page.length < limit) {
      page.push(row);
      matched += 1;
    } else {
      more = true;
      matched += 1;
      // Without a term the first page needs no walk: the count comes from the table.
      if (!term || cursor) break;
    }
  }

  const total = (database.prepare('SELECT COUNT(*) AS n FROM people').get() as { n: number }).n;
  const first = !cursor;
  return {
    people: page.map((r) => ({
      id: r.id,
      prenom: r.first_name,
      nom: r.last_name,
      level: r.level,
      role: r.role,
      linked: r.auth_sub !== null,
      auth_sub: r.auth_sub,
      formation: r.formation,
    })),
    total,
    matched: first ? (term ? matched : total) : null,
    nextCursor: more ? encodeCursor(page[page.length - 1]) : null,
  };
}

/** Counters for the administration dashboard, without shipping a single row. */
export function getAdminCounts(): { people: number; relationships: number } {
  const database = getDatabase();
  const count = (table: 'people' | 'relationships') =>
    (database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { people: count('people'), relationships: count('relationships') };
}

/**
 * Create an opaque session (7 days) for a `people` record. `viaHandoff` MARKS a session a Canari
 * handoff opened - the ordinary session, same lifetime, same cookie, one column apart - which may
 * change nothing until a MiConnect sign-in (`#lib/server/handoff/step-up.js`).
 */
export function createSession(
  personId: string,
  options: { viaHandoff?: boolean } = {}
): {
  token: string;
  expiresAt: number;
} {
  const database = getDatabase();
  const token = randomUUID();
  const expiresAt = nowEpoch() + SESSION_TTL_SECONDS;
  runOutsideSuggestionInputs(database, () =>
    database
      .prepare(
        'INSERT INTO sessions (token, person_id, expires_at, via_handoff) VALUES (?, ?, ?, ?)'
      )
      .run(token, personId, expiresAt, options.viaHandoff === true ? 1 : 0)
  );
  return { token, expiresAt };
}

/** A linked record as the handoff admits it: who the token's `sub` is, and what the gate reads. */
export interface HandoffPerson {
  id: string;
  firstName: string;
  lastName: string;
  formation: string | null;
  role: string;
}

/** The `people` record linked to this Authentik sub, as the handoff needs it, else null. */
export function getHandoffPerson(authSub: string): HandoffPerson | null {
  const row = getDatabase()
    .prepare(
      `SELECT id, first_name AS firstName, last_name AS lastName, formation, role
       FROM people WHERE auth_sub = ?`
    )
    .get(authSub) as HandoffPerson | null;
  return row ?? null;
}

/**
 * Spends one handoff token: the single-use decision. The INSERT is the decision - nothing reads
 * first and writes afterwards, so two redemptions of one token cannot both win. The rows whose
 * token can no longer verify go first, by proof rather than by a timer: a row whose `exp` is more
 * than `leewaySeconds` past belongs to a token the verifier refuses as expired before it gets here.
 *
 * When `personId` is given, the MARKED session is opened in the SAME transaction (and `replaced`,
 * another session of this browser, deleted): a token is never spent without its session, nor a
 * session left half replaced.
 *
 * @returns the session opened (null when `personId` is null), or `replayed` when already spent
 */
export function redeemHandoffToken(input: {
  jti: string;
  sub: string;
  exp: number;
  nowSeconds: number;
  leewaySeconds: number;
  personId: string | null;
  replaced: string | null;
}): { replayed: true } | { replayed: false; session: { token: string; expiresAt: number } | null } {
  const database = getDatabase();
  return database.transaction(() => {
    database
      .prepare('DELETE FROM handoff_redemptions WHERE exp < ?')
      .run(input.nowSeconds - input.leewaySeconds);
    const inserted = database
      .prepare(
        'INSERT OR IGNORE INTO handoff_redemptions (jti, sub, exp, redeemed_at) VALUES (?, ?, ?, ?)'
      )
      .run(input.jti, input.sub, input.exp, input.nowSeconds);
    if (inserted.changes !== 1) {
      return { replayed: true as const };
    }
    if (input.personId === null) {
      return { replayed: false as const, session: null };
    }
    if (input.replaced) {
      deleteSession(input.replaced);
    }
    return {
      replayed: false as const,
      session: createSession(input.personId, { viaHandoff: true }),
    };
  })();
}

/** Resolve the `people` record of a valid (non-expired) session, else null. */
export function getSessionPerson(token: string): SessionPerson | null {
  const database = getDatabase();
  const row = database
    .prepare(
      `SELECT p.id, p.first_name, p.last_name, p.level,
              p.auth_sub, p.formation, p.role, s.via_handoff
       FROM sessions s
       JOIN people p ON p.id = s.person_id
       WHERE s.token = ? AND s.expires_at > ?`
    )
    .get(token, nowEpoch()) as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
    auth_sub: string | null;
    formation: string | null;
    role: string;
    via_handoff: number;
  } | null;
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    prenom: row.first_name,
    nom: row.last_name,
    level: row.level,
    auth_sub: row.auth_sub,
    formation: row.formation,
    role: row.role,
    viaHandoff: row.via_handoff === 1,
  };
}

/** Delete a session (logout). */
export function deleteSession(token: string): void {
  const database = getDatabase();
  runOutsideSuggestionInputs(database, () =>
    database.prepare('DELETE FROM sessions WHERE token = ?').run(token)
  );
}

/** Purge expired sessions (called opportunistically at login). */
export function deleteExpiredSessions(): void {
  const database = getDatabase();
  runOutsideSuggestionInputs(database, () =>
    database.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(nowEpoch())
  );
}

// ============================================
// PENDING LINKS (login disambiguation screen)
// ============================================

const PENDING_TTL_SECONDS = 60 * 15; // 15 minutes

/**
 * Store an SSO identity awaiting a link choice (ambiguous case). The opaque
 * token is set as a cookie; the identity (verified sub) stays server-side to
 * prevent tampering with the choice.
 */
export function createPendingLink(identity: OidcIdentity): string {
  const database = getDatabase();
  const token = randomUUID();
  runOutsideSuggestionInputs(database, () =>
    database
      .prepare(
        `INSERT INTO pending_links
        (token, sub, first_name, last_name, level, formation, role, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        token,
        identity.sub,
        identity.firstName,
        identity.lastName,
        identity.level,
        identity.formation,
        identity.role,
        nowEpoch() + PENDING_TTL_SECONDS
      )
  );
  return token;
}

/** Fetch the pending (non-expired) identity for a token, else null. */
export function getPendingLink(token: string): OidcIdentity | null {
  const database = getDatabase();
  const row = database
    .prepare(
      `SELECT sub, first_name, last_name, level, formation, role
       FROM pending_links WHERE token = ? AND expires_at > ?`
    )
    .get(token, nowEpoch()) as {
    sub: string;
    first_name: string;
    last_name: string;
    level: number | null;
    formation: string | null;
    role: string;
  } | null;
  if (!row) {
    return null;
  }
  return {
    sub: row.sub,
    firstName: row.first_name,
    lastName: row.last_name,
    level: row.level,
    formation: row.formation,
    role: row.role,
  };
}

/** Delete a pending link request (after resolution or expiry). */
export function deletePendingLink(token: string): void {
  const database = getDatabase();
  runOutsideSuggestionInputs(database, () =>
    database.prepare('DELETE FROM pending_links WHERE token = ?').run(token)
  );
}

/** Purge expired pending link requests. */
export function deleteExpiredPendingLinks(): void {
  const database = getDatabase();
  runOutsideSuggestionInputs(database, () =>
    database.prepare('DELETE FROM pending_links WHERE expires_at <= ?').run(nowEpoch())
  );
}

// ============================================
// ID GENERATION
// ============================================

/** Normalize a name fragment for an id: lowercase, accent-free, alphanumeric. */
function slugPart(value: string): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Generate a unique `prenom.nom` id for a placeholder record. On collision:
 * append `.promo` then `.idx`. The id is stable (never changes after creation).
 * Distinct from account ids created from scratch (= the Authentik sub).
 */
export function generatePersonId(
  firstName: string,
  lastName: string,
  level: number | null
): string {
  const database = getDatabase();
  const exists = (id: string): boolean =>
    database.prepare('SELECT 1 FROM people WHERE id = ?').get(id) != null;

  const base = `${slugPart(firstName)}.${slugPart(lastName)}`.replace(/^\.|\.$/g, '') || 'anonyme';
  if (!exists(base)) {
    return base;
  }
  const stem = level !== null ? `${base}.${level}` : base;
  if (level !== null && !exists(stem)) {
    return stem;
  }
  let idx = 2;
  while (exists(`${stem}.${idx}`)) {
    idx += 1;
  }
  return `${stem}.${idx}`;
}

// ============================================
// RELATIONSHIPS OPERATIONS
// ============================================

export function getAllRelationships(): JsonRelation[] {
  const database = getDatabase();
  const stmt = database.prepare(`
		SELECT source_id, target_id, type
		FROM relationships
		ORDER BY id
	`);

  const rows = stmt.all() as {
    source_id: string;
    target_id: string;
    type: string;
  }[];
  return rows.map((row) => ({
    source: row.source_id,
    target: row.target_id,
    type: row.type,
  }));
}

/**
 * The tooling primitive for a bulk load of links: no promo, cap or cycle check (an import replays
 * history the rules did not exist for), but the one-link-per-pair rule `addParrainage` keeps
 * (`edgeExists`) holds here too. A link whose pair already exists, in ANY type, is skipped with a
 * warn naming the link that holds the pair and both types; a self-link is skipped the same way. A
 * bulk import on 2026-09-27 wrote a parrainage next to an adoption of the same pair, and the
 * person sheet threw `each_key_duplicate` on it. No route uses it: links go through `addParrainage`.
 *
 * @returns true when the link was written
 */
export function createRelationship(relationship: JsonRelation): boolean {
  const { source, target, type } = relationship;
  if (source === target) {
    console.warn(`[Database] createRelationship skips a ${type} self-link`);
    return false;
  }
  const database = getDatabase();
  const held = database
    .prepare('SELECT id, type FROM relationships WHERE source_id = ? AND target_id = ?')
    .get(source, target) as { id: number; type: string } | null;
  if (held) {
    console.warn(
      `[Database] createRelationship skips a ${type} link: relationships row ${held.id} (${held.type}) already links that pair`
    );
    return false;
  }
  database
    .prepare('INSERT INTO relationships (source_id, target_id, type) VALUES (?, ?, ?)')
    .run(source, target, type);
  return true;
}

export function deleteRelationship(source: string, target: string, type?: string): boolean {
  const database = getDatabase();
  let query = 'DELETE FROM relationships WHERE source_id = ? AND target_id = ?';
  const params: string[] = [source, target];

  if (type) {
    query += ' AND type = ?';
    params.push(type);
  }

  const stmt = database.prepare(query);
  const result = stmt.run(...params);
  return result.changes > 0;
}

// ============================================
// ENTOURAGE / GODPARENT CONSTRAINTS
// ============================================

/** Godparent link type: official or adoption. */
export type RelationKind = 'parrainage' | 'adoption';

/** True if the value is a known link type. */
export function isRelationKind(value: unknown): value is RelationKind {
  return value === 'parrainage' || value === 'adoption';
}

/**
 * Maximum godparents (parrains/marraines) per person and per type. A person has
 * at most 1 official godparent and 1 adoption godparent.
 */
export const MAX_PARRAINS: Record<RelationKind, number> = {
  parrainage: 1,
  adoption: 1,
};

/**
 * Maximum godchildren (fillots/fillotes) per person and per type. A person has
 * at most 3 official godchildren and 2 adoption godchildren.
 */
export const MAX_FILLOTS: Record<RelationKind, number> = {
  parrainage: 3,
  adoption: 2,
};

/** Machine code for a godparent-rule violation. */
export type RelationErrorCode =
  | 'INVALID_KIND'
  | 'SELF'
  | 'NOT_FOUND'
  | 'DUPLICATE'
  | 'MAX_PARRAIN'
  | 'MAX_FILLOT'
  | 'CYCLE'
  | 'PROMO_UNKNOWN'
  | 'PROMO_ORDER'
  | 'PROMO_GAP';

/**
 * Business error for a rejected godparent link (rules 1/1/3/2, cycle,
 * duplicate). The `message` is a localized string, ready to show to the user.
 */
export class RelationError extends Error {
  code: RelationErrorCode;
  constructor(code: RelationErrorCode, message: string) {
    super(message);
    this.name = 'RelationError';
    this.code = code;
  }
}

/**
 * A SOFT rule tripped (promo order or gap): the link is valid once the caller acknowledges
 * `code`, so it is a distinct type - consumers branch on `instanceof`, never on the message.
 */
export class RelationWarning extends RelationError {
  declare code: PromoWarningCode;
  constructor(code: PromoWarningCode, message: string) {
    super(code, message);
    this.name = 'RelationWarning';
  }
}

/** Number of godparents of a given type pointing at `personId` (incoming links). */
function countIncoming(personId: string, kind: RelationKind): number {
  const row = getDatabase()
    .prepare('SELECT COUNT(*) AS c FROM relationships WHERE target_id = ? AND type = ?')
    .get(personId, kind) as { c: number };
  return row.c;
}

/** Number of godchildren of a given type from `personId` (outgoing links). */
function countOutgoing(personId: string, kind: RelationKind): number {
  const row = getDatabase()
    .prepare('SELECT COUNT(*) AS c FROM relationships WHERE source_id = ? AND type = ?')
    .get(personId, kind) as { c: number };
  return row.c;
}

/** True if a link (of any type) from source to target already exists. */
function edgeExists(sourceId: string, targetId: string): boolean {
  return (
    getDatabase()
      .prepare('SELECT 1 FROM relationships WHERE source_id = ? AND target_id = ?')
      .get(sourceId, targetId) != null
  );
}

/** True if a record exists. */
function personExists(id: string): boolean {
  return getDatabase().prepare('SELECT 1 FROM people WHERE id = ?').get(id) != null;
}

/** Promotion (year of entry) of a record, or null if unknown or absent. */
function personLevel(id: string): number | null {
  const row = getDatabase().prepare('SELECT level FROM people WHERE id = ?').get(id) as {
    level: number | null;
  } | null;
  return row ? row.level : null;
}

/**
 * True if `toId` is reachable from `fromId` by following parrain -> fillot
 * links (source -> target). Used to detect cycles: adding source -> target
 * would create a cycle if target can already reach source.
 */
function canReach(fromId: string, toId: string): boolean {
  const database = getDatabase();
  const stmt = database.prepare('SELECT target_id FROM relationships WHERE source_id = ?');
  const visited = new Set<string>();
  const queue: string[] = [fromId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (current === toId) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    const rows = stmt.all(current) as { target_id: string }[];
    for (const r of rows) {
      if (!visited.has(r.target_id)) {
        queue.push(r.target_id);
      }
    }
  }
  return false;
}

/**
 * Create a godparent link `sourceId` (godparent) -> `targetId` (godchild) of the
 * given type, enforcing every rule. HARD rules throw `RelationError`: no self-link, both
 * records must exist, no duplicate, maxima 1/1/3/2, no cycle, both promos known. SOFT promo
 * rules (godchild older than the godparent, or more than MAX_PROMO_GAP years younger) throw
 * `RelationWarning` unless their code is listed in `acknowledged` (owner, 2026-11-27); the
 * decision is made here, server-side, from the pair's real promos.
 */
export function addParrainage(
  sourceId: string,
  targetId: string,
  kind: RelationKind,
  acknowledged: readonly string[] = []
): void {
  console.debug(
    `[Entourage] addParrainage source=${ficheRef(sourceId)} target=${ficheRef(targetId)} kind=${kind}`
  );
  if (!isRelationKind(kind)) {
    throw new RelationError('INVALID_KIND', m.rel_err_invalid_kind());
  }
  if (sourceId === targetId) {
    throw new RelationError('SELF', m.rel_err_self());
  }
  if (!personExists(sourceId) || !personExists(targetId)) {
    throw new RelationError('NOT_FOUND', m.rel_err_not_found());
  }
  if (edgeExists(sourceId, targetId)) {
    throw new RelationError('DUPLICATE', m.rel_err_duplicate());
  }
  if (countOutgoing(sourceId, kind) >= MAX_FILLOTS[kind]) {
    throw new RelationError(
      'MAX_FILLOT',
      kind === 'parrainage' ? m.rel_err_max_fillot_official() : m.rel_err_max_fillot_adoption()
    );
  }
  if (countIncoming(targetId, kind) >= MAX_PARRAINS[kind]) {
    throw new RelationError(
      'MAX_PARRAIN',
      kind === 'parrainage' ? m.rel_err_max_parrain_official() : m.rel_err_max_parrain_adoption()
    );
  }
  if (canReach(targetId, sourceId)) {
    throw new RelationError('CYCLE', m.rel_err_cycle());
  }
  // Promo rules: source = godparent, target = godchild. Both promos must be known (hard); the
  // order and the gap are warnings the caller may acknowledge.
  const promoVerdict = checkPromoPair(personLevel(sourceId), personLevel(targetId));
  if (promoVerdict === 'PROMO_UNKNOWN') {
    throw new RelationError('PROMO_UNKNOWN', m.rel_err_promo_unknown());
  }
  if (promoVerdict !== null && !acknowledged.includes(promoVerdict)) {
    console.debug(`[Entourage] addParrainage warns ${promoVerdict}`);
    throw new RelationWarning(
      promoVerdict,
      promoVerdict === 'PROMO_ORDER'
        ? m.rel_warn_promo_order()
        : m.rel_warn_promo_gap({ max: MAX_PROMO_GAP })
    );
  }
  getDatabase()
    .prepare('INSERT INTO relationships (source_id, target_id, type) VALUES (?, ?, ?)')
    .run(sourceId, targetId, kind);
}

/** Raw godparent link (a `relationships` row), else null. */
export function getRelationshipById(id: number): {
  id: number;
  source_id: string;
  target_id: string;
  type: string;
} | null {
  const row = getDatabase()
    .prepare('SELECT id, source_id, target_id, type FROM relationships WHERE id = ?')
    .get(id) as { id: number; source_id: string; target_id: string; type: string } | null;
  return row ?? null;
}

/** Delete a godparent link by its id. True if a row was removed. */
export function removeRelationshipById(id: number): boolean {
  return getDatabase().prepare('DELETE FROM relationships WHERE id = ?').run(id).changes > 0;
}

/** A member of a person's entourage (a parrain or a fillot). */
export interface EntourageMember {
  relId: number;
  kind: RelationKind;
  id: string;
  prenom: string;
  nom: string;
  level: number | null;
  /** True when this member is a real account (auth_sub set); false = placeholder. */
  linked: boolean;
}

/** A person's direct entourage: incoming parrains, outgoing fillots. */
export interface Entourage {
  parrains: EntourageMember[];
  fillots: EntourageMember[];
}

/** Raw row of a relationship + people join. */
interface EntourageRow {
  relId: number;
  type: string;
  id: string;
  first_name: string;
  last_name: string;
  level: number | null;
  auth_sub: string | null;
}

function toMember(row: EntourageRow): EntourageMember {
  return {
    relId: row.relId,
    kind: row.type === 'adoption' ? 'adoption' : 'parrainage',
    id: row.id,
    prenom: row.first_name,
    nom: row.last_name,
    level: row.level,
    linked: row.auth_sub !== null,
  };
}

/**
 * A person's direct entourage. `parrains` = incoming links (source = parrain),
 * `fillots` = outgoing links (target = fillot).
 */
export function getEntourage(personId: string): Entourage {
  const database = getDatabase();
  const parrains = (
    database
      .prepare(
        `SELECT r.id AS relId, r.type, p.id, p.first_name, p.last_name, p.level, p.auth_sub
         FROM relationships r JOIN people p ON p.id = r.source_id
         WHERE r.target_id = ? ORDER BY r.type, p.last_name`
      )
      .all(personId) as EntourageRow[]
  ).map(toMember);
  const fillots = (
    database
      .prepare(
        `SELECT r.id AS relId, r.type, p.id, p.first_name, p.last_name, p.level, p.auth_sub
         FROM relationships r JOIN people p ON p.id = r.target_id
         WHERE r.source_id = ? ORDER BY r.type, p.last_name`
      )
      .all(personId) as EntourageRow[]
  ).map(toMember);
  return { parrains, fillots };
}

/** Number of parrainage relationships touching a person (as source or target). */
export function countPersonRelations(id: string): number {
  const row = getDatabase()
    .prepare('SELECT COUNT(*) AS n FROM relationships WHERE source_id = ? OR target_id = ?')
    .get(id, id) as { n: number };
  return row.n;
}

/** True if a and b are directly linked by a relationship (either direction). */
export function areDirectlyRelated(aId: string, bId: string): boolean {
  const row = getDatabase()
    .prepare(
      `SELECT 1 FROM relationships
       WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)
       LIMIT 1`
    )
    .get(aId, bId, bId, aId);
  return row != null;
}

/**
 * True if a and b belong to the same parrainage family: the same connected
 * component of the relationship graph, edges traversed in BOTH directions and
 * regardless of type. A person is trivially in their own family. This lets a
 * member edit any node of the tree they belong to without granting global edit
 * rights. BFS over the graph; fine for the Sky roster size.
 */
export function isSameFamily(aId: string, bId: string): boolean {
  if (aId === bId) {
    return true;
  }
  const database = getDatabase();
  const outStmt = database.prepare(
    'SELECT target_id AS other FROM relationships WHERE source_id = ?'
  );
  const inStmt = database.prepare(
    'SELECT source_id AS other FROM relationships WHERE target_id = ?'
  );
  const visited = new Set<string>();
  const queue: string[] = [aId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    if (current === bId) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const stmt of [outStmt, inStmt]) {
      for (const r of stmt.all(current) as { other: string }[]) {
        if (!visited.has(r.other)) {
          queue.push(r.other);
        }
      }
    }
  }
  return false;
}

/**
 * Update a placeholder's identity (name/promo), enforcing the "NOM Prenom"
 * format. No-op (returns false) when the record is missing or is a real account
 * (auth_sub set): a linked person's identity is owned by MiConnect and must not
 * be edited by relatives here.
 */
export function updatePlaceholderIdentity(
  id: string,
  firstName: string,
  lastName: string,
  level: number | null
): boolean {
  const changes = getDatabase()
    .prepare(
      `UPDATE people SET first_name = ?, last_name = ?, level = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND auth_sub IS NULL`
    )
    .run(formatFirstName(firstName), formatLastName(lastName), level, id).changes;
  return changes > 0;
}

/**
 * Delete a placeholder record and its relationships/links. Refuses (returns false)
 * on a real account (auth_sub set) so an actual user is never removed this way.
 */
export function deletePlaceholderPerson(id: string): boolean {
  const database = getDatabase();
  return database.transaction(() => {
    const row = database.prepare('SELECT auth_sub FROM people WHERE id = ?').get(id) as {
      auth_sub: string | null;
    } | null;
    if (!row || row.auth_sub !== null) {
      return false;
    }
    database.prepare('DELETE FROM relationships WHERE source_id = ? OR target_id = ?').run(id, id);
    database.prepare('DELETE FROM people WHERE id = ?').run(id);
    return true;
  })();
}

// ============================================
// MERGE SUGGESTIONS (near-duplicate detection)
// ============================================

/** A person as shown in a merge suggestion. */
export interface MergeSuggestionPerson {
  id: string;
  prenom: string;
  nom: string;
  level: number | null;
  linked: boolean;
}

/** A candidate pair of near-duplicate records for the admin to review. */
export interface MergeSuggestion {
  a: MergeSuggestionPerson;
  b: MergeSuggestionPerson;
  distance: number;
}

/**
 * Canonical, order-independent key for a pair of ids. Uses a NUL separator,
 * which cannot appear in an id, so distinct pairs never collide.
 */
function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

/**
 * Near-duplicate pairs for the admin to review: two records whose names are equal
 * or nearly equal (edit distance <= NAME_MATCH_MAX_DISTANCE, nom/prenom inversion
 * tolerated) with compatible promo (equal, unknown on one side, or within a
 * small year tolerance). Pairs where BOTH are real accounts are excluded (two
 * distinct people cannot be merged), as are pairs the admin has ignored. Sorted
 * closest first (ties in roster order), capped.
 *
 * COST. The scan is pairwise, and it runs on the one thread that serves every request: at a few
 * thousand people it held the event loop for seconds, so an unrelated endpoint answered late too.
 * Two things keep it short. The scan itself is cheap (each name normalized ONCE, people ordered by
 * key length so only the window within the tolerance is visited, a banded distance that gives up
 * after a few characters). And its answer is CACHED: it is a pure function of the `people` and
 * `ignored_merge_pairs` rows, and SQLite's `total_changes()` counts every row any statement on
 * this handle inserted, updated or deleted - so the cache is valid exactly while that counter has
 * not moved, and the first write (a merge, an import through a reopened handle, an ignored pair, a
 * new star) makes the next call recompute. Session and pending-link writes (the session row of a
 * login, logout, the expiry sweeps) are the one exception: they are taken out of the count, see
 * `suggestionInputsVersion`, and no longer cost a rescan. A login that links or updates a person
 * still costs ONE rescan: its `UPDATE people ... last_login` is deliberately not wrapped (a safe
 * over-invalidation, the same statement can change a name or a formation).
 *
 * `total_changes()` is PER CONNECTION: the cache is exact only because a single process writes
 * `sky.db` through this one handle. A second instance or an external writer would go unseen.
 */
export function getMergeSuggestions(limit = 100): MergeSuggestion[] {
  const database = getDatabase();
  const version = suggestionInputsVersion(database);
  if (mergeSuggestionsCache?.handle !== database || mergeSuggestionsCache.version !== version) {
    const started = performance.now();
    const all = computeMergeSuggestions(database);
    mergeSuggestionsCache = { handle: database, version, all };
    mergeSuggestionsStats.recomputes += 1;
    console.debug(
      `[MergeSuggestions] recomputed: ${all.length} pair(s) in ${Math.round(performance.now() - started)} ms`
    );
  }
  return mergeSuggestionsCache.all.slice(0, limit);
}

/** The last full list, and the handle + inputs version it was computed at. */
let mergeSuggestionsCache: {
  handle: Database;
  version: number;
  all: MergeSuggestion[];
} | null = null;

/**
 * TEST INSTRUMENTATION, read by nothing in production. It lets the tests pin the scan's two promises:
 * the cache exists (`recomputes`, cumulative, moves only when a call really scanned) and the scan is
 * bounded (`pairsVisited`, PER SCAN: the last scan's count, overwritten by the next, not cumulative).
 */
export const mergeSuggestionsStats = { recomputes: 0, pairsVisited: 0 };

/** Changes made on the handle by statements that cannot alter the suggestions; see below. */
let outsideChanges: { handle: Database; count: number } | null = null;

/** SQLite's count of every row changed through this handle so far. */
function totalChanges(database: Database): number {
  return (database.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
}

/**
 * The version of the suggestions' inputs on this handle: `total_changes()` minus the changes made
 * by {@link runOutsideSuggestionInputs}. The inputs are the `people` and `ignored_merge_pairs`
 * rows; every write to them moves `total_changes()` and is NOT wrapped, so it moves this version.
 * The wrapped writes touch only `sessions` and `pending_links`, which no suggestion reads, and
 * they are measured as the exact `total_changes()` delta of ONE synchronous statement, so nothing
 * else can be inside the delta. The way it could go stale is a future write to an input table that
 * is wrapped by mistake - the wrapper's name and its only call sites (those two tables) are the
 * guard, and `tests/merge-suggestions.bun.ts` pins both directions.
 */
function suggestionInputsVersion(database: Database): number {
  const outside = outsideChanges?.handle === database ? outsideChanges.count : 0;
  return totalChanges(database) - outside;
}

/**
 * Runs ONE write to a table the merge suggestions do not read (`sessions`, `pending_links`:
 * login, logout and the expiry sweeps fire on every sign-in) and keeps its changes out of the
 * cache key, so they do not cost the admin a rescan.
 *
 * CONTRACT. `write` is ONE synchronous statement on `database` - nothing else may run inside it,
 * or its changes would be hidden from the key too - and it must NEVER touch `people` or
 * `ignored_merge_pairs`: a wrapped write to an input would leave a stale list in the cache. The
 * delta is counted in a `finally`, so a statement that throws after changing rows is still excluded
 * rather than misread as an input change.
 */
function runOutsideSuggestionInputs<T>(database: Database, write: () => T): T {
  const before = totalChanges(database);
  try {
    return write();
  } finally {
    const delta = totalChanges(database) - before;
    if (outsideChanges?.handle !== database) {
      outsideChanges = { handle: database, count: 0 };
    }
    outsideChanges.count += delta;
  }
}

/**
 * Upsert a person's wizard state: ONE statement on a table the merge suggestions do not read,
 * so it runs outside their cache key (a wizard event must not cost the admin a rescan).
 */
export function writeOnboardingRow(
  personId: string,
  state: { opened: boolean; godparentSeen: boolean; tour: string }
): void {
  const database = getDatabase();
  runOutsideSuggestionInputs(database, () =>
    database
      .prepare(
        `INSERT INTO onboarding (person_id, opened, godparent_seen, tour_state)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(person_id) DO UPDATE SET opened = excluded.opened,
           godparent_seen = excluded.godparent_seen, tour_state = excluded.tour_state,
           updated_at = CURRENT_TIMESTAMP`
      )
      .run(personId, state.opened ? 1 : 0, state.godparentSeen ? 1 : 0, state.tour)
  );
}

/** Every qualifying pair, sorted closest first: the uncached scan behind `getMergeSuggestions`. */
function computeMergeSuggestions(database: Database): MergeSuggestion[] {
  const people = database
    .prepare('SELECT id, first_name, last_name, level, auth_sub FROM people')
    .all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
    auth_sub: string | null;
  }[];

  const ignored = new Set(
    (
      database.prepare('SELECT a_id, b_id FROM ignored_merge_pairs').all() as {
        a_id: string;
        b_id: string;
      }[]
    ).map((r) => pairKey(r.a_id, r.b_id))
  );

  const keys = people.map((p) => nameKey(p.last_name, p.first_name));
  // Indexes ordered by key length: a pair further apart in length than the tolerance cannot match,
  // and neither can anything after it, so each person scans a short window instead of the roster.
  const byLength = people.map((_, i) => i).sort((x, y) => keys[x].length - keys[y].length);

  const toSuggestionPerson = (p: (typeof people)[number]): MergeSuggestionPerson => ({
    id: p.id,
    prenom: p.first_name,
    nom: p.last_name,
    level: p.level,
    linked: p.auth_sub !== null,
  });

  // Flat per-person facts for the inner loop (-1 = promo unknown).
  const levels = people.map((p) => p.level ?? -1);
  const linked = people.map((p) => p.auth_sub !== null);
  const lengths = keys.map((k) => k.length);

  const found: { i: number; j: number; distance: number }[] = [];
  let pairsVisited = 0;
  for (let x = 0; x < byLength.length; x++) {
    const p = byLength[x];
    for (let y = x + 1; y < byLength.length; y++) {
      const q = byLength[y];
      if (lengths[q] - lengths[p] > NAME_MATCH_MAX_DISTANCE) {
        break;
      }
      pairsVisited += 1;
      if (linked[p] && linked[q]) {
        continue; // two real accounts: not mergeable
      }
      // Promo compatibility: equal, unknown on one side, or within a small year
      // tolerance (a data-entry slip, or a legacy record carrying the graduation
      // year instead of the entry year the promotion actually is).
      if (levels[p] !== -1 && levels[q] !== -1 && Math.abs(levels[p] - levels[q]) > 3) {
        continue;
      }
      const d = levenshteinWithin(keys[p], keys[q], NAME_MATCH_MAX_DISTANCE);
      if (d > NAME_MATCH_MAX_DISTANCE) {
        continue;
      }
      const i = Math.min(p, q);
      const j = Math.max(p, q);
      if (ignored.has(pairKey(people[i].id, people[j].id))) {
        continue;
      }
      found.push({ i, j, distance: d });
    }
  }

  mergeSuggestionsStats.pairsVisited = pairsVisited;
  // Roster order breaks ties, as the original i-then-j scan did.
  found.sort((u, v) => u.distance - v.distance || u.i - v.i || u.j - v.j);
  return found.map(({ i, j, distance }) => ({
    a: toSuggestionPerson(people[i]),
    b: toSuggestionPerson(people[j]),
    distance,
  }));
}

/** Mark a suggested pair as ignored so it stops being proposed. */
export function ignoreMergePair(aId: string, bId: string): void {
  const [x, y] = aId < bId ? [aId, bId] : [bId, aId];
  getDatabase()
    .prepare('INSERT OR IGNORE INTO ignored_merge_pairs (a_id, b_id) VALUES (?, ?)')
    .run(x, y);
}

/** An entourage member exposed to an external app (Canari): keyed by sub. */
export interface ExternalEntourageMember {
  prenom: string;
  nom: string;
  level: number | null;
  kind: RelationKind;
  sub: string | null; // the member's Authentik sub (to link to their Canari profile)
}

/** A person's entourage (parrains/fillots), keyed by their Authentik sub. */
export interface ExternalEntourage {
  found: boolean;
  parrains: ExternalEntourageMember[];
  fillots: ExternalEntourageMember[];
}

interface ExternalRow {
  type: string;
  first_name: string;
  last_name: string;
  level: number | null;
  auth_sub: string | null;
}

function toExternalMember(row: ExternalRow): ExternalEntourageMember {
  return {
    prenom: row.first_name,
    nom: row.last_name,
    level: row.level,
    kind: row.type === 'adoption' ? 'adoption' : 'parrainage',
    sub: row.auth_sub,
  };
}

/**
 * A person's entourage resolved by their Authentik sub (= the shared key with
 * Canari). Returns `found: false` if no record is linked to this sub. Each
 * member carries its own sub so Canari can link to its profile.
 */
export function getEntourageBySub(sub: string): ExternalEntourage {
  const database = getDatabase();
  const person = database.prepare('SELECT id FROM people WHERE auth_sub = ?').get(sub) as {
    id: string;
  } | null;
  if (!person) {
    return { found: false, parrains: [], fillots: [] };
  }
  const parrains = (
    database
      .prepare(
        `SELECT r.type, p.first_name, p.last_name, p.level, p.auth_sub
         FROM relationships r JOIN people p ON p.id = r.source_id
         WHERE r.target_id = ? ORDER BY r.type, p.last_name`
      )
      .all(person.id) as ExternalRow[]
  ).map(toExternalMember);
  const fillots = (
    database
      .prepare(
        `SELECT r.type, p.first_name, p.last_name, p.level, p.auth_sub
         FROM relationships r JOIN people p ON p.id = r.target_id
         WHERE r.source_id = ? ORDER BY r.type, p.last_name`
      )
      .all(person.id) as ExternalRow[]
  ).map(toExternalMember);
  return { found: true, parrains, fillots };
}

/** A namesake record proposed as a link candidate (dedup at creation). */
export interface NamesakeCandidate {
  id: string;
  firstName: string;
  lastName: string;
  level: number | null;
  linked: boolean;
}

/**
 * Records whose normalized last+first name match, linked or not (dedup when
 * creating an entourage member: propose linking rather than duplicating).
 */
export function findPeopleByName(lastName: string, firstName: string): NamesakeCandidate[] {
  const rows = getDatabase()
    .prepare('SELECT id, first_name, last_name, level, auth_sub FROM people')
    .all() as {
    id: string;
    first_name: string;
    last_name: string;
    level: number | null;
    auth_sub: string | null;
  }[];
  const nLast = normalizeName(lastName);
  const nFirst = normalizeName(firstName);
  return rows
    .filter((r) => normalizeName(r.last_name) === nLast && normalizeName(r.first_name) === nFirst)
    .map((r) => ({
      id: r.id,
      firstName: r.first_name,
      lastName: r.last_name,
      level: r.level,
      linked: r.auth_sub !== null,
    }));
}

/**
 * Create a placeholder record (no account) for an entourage member. The id is
 * generated as `prenom.nom[.promo][.idx]`. `createdBy` records the author.
 */
export function createPlaceholderPerson(
  firstName: string,
  lastName: string,
  level: number | null,
  createdBy: string
): string {
  // Enforce the display convention at creation: "NOM" uppercase, "Prenom" capitalized.
  const nom = formatLastName(lastName);
  const prenom = formatFirstName(firstName);
  const id = generatePersonId(prenom, nom, level);
  console.debug(`[Entourage] createPlaceholderPerson id=${ficheRef(id)} by=${ficheRef(createdBy)}`);
  getDatabase()
    .prepare(
      `INSERT INTO people (id, first_name, last_name, level, created_by)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(id, prenom, nom, level, createdBy);
  return id;
}

/**
 * Atomically create a placeholder star AND link it to `centerId` in one
 * transaction. The relation rules (addParrainage: promo order/gap, slot maxima,
 * cycle, ...) are enforced INSIDE the transaction, so any violation rolls back
 * the creation - no orphan placeholder is ever persisted. This is why linking
 * validation must not run after a standalone createPlaceholderPerson. Returns the
 * new person id; throws `RelationError` (nothing persisted) on a rule violation.
 */
export function createPlaceholderAndLink(
  firstName: string,
  lastName: string,
  level: number | null,
  createdBy: string,
  centerId: string,
  role: 'parrain' | 'fillot',
  kind: RelationKind,
  acknowledged: readonly string[] = []
): string {
  console.debug(
    `[Entourage] createPlaceholderAndLink center=${ficheRef(centerId)} role=${role} kind=${kind}`
  );
  return getDatabase().transaction(() => {
    const id = createPlaceholderPerson(firstName, lastName, level, createdBy);
    // parrain = the new star is the godparent (source), fillot = the godchild.
    const sourceId = role === 'parrain' ? id : centerId;
    const targetId = role === 'parrain' ? centerId : id;
    addParrainage(sourceId, targetId, kind, acknowledged);
    return id;
  })();
}

// ============================================
// GRAPH DATA EXPORT (for the star map)
// ============================================

export function exportGraphData(): GraphDataFile {
  const people = getAllPeople();
  const relationships = getAllRelationships();

  const peopleMap: Record<string, Person> = {};
  for (const person of people) {
    peopleMap[person.id] = person;
  }

  return {
    people: peopleMap,
    relationships,
  };
}

// ============================================
// ADDITIONAL HELPER FUNCTIONS
// ============================================

// Alias for getPersonById
export function getPerson(id: string): Person | null {
  return getPersonById(id);
}

// ============================================
// POSITIONS CALCULATION
// ============================================

/** Outcome of the last positions recompute, so failures are observable. */
export interface PositionsStatus {
  ok: boolean;
  at: number; // epoch seconds
  positioned: number; // nodes written to positions.json
  total: number; // people in the database
  error: string | null; // failure detail
}

let lastPositionsStatus: PositionsStatus | null = null;

/** Last positions recompute status (null if none ran in this process yet). */
export function getPositionsStatus(): PositionsStatus | null {
  return lastPositionsStatus;
}

/**
 * Recompute the star-map positions in-process (TypeScript ForceAtlas2 layout,
 * see `positions.ts`) and write them to database/positions.json, recording the
 * outcome in `lastPositionsStatus` so callers and the admin dashboard can tell
 * whether it worked. Rejects with a detailed Error on failure instead of failing
 * silently: the map shows only positioned nodes, so a swallowed error hides
 * people. Kept async for call-site compatibility even though the work is sync.
 */
export function recalculatePositions(): Promise<PositionsStatus> {
  return positionsJob.request();
}

/**
 * Every layout request goes through here: one run in flight, a burst of writes coalesced into one
 * more run that reads the graph when it STARTS (see `Coalescer`). The layout itself runs on a
 * worker thread, so the event loop - and every other request - never waits for it, and readers of
 * `positions.json` keep the last complete file until the next one is renamed over it.
 */
const positionsJob = new Coalescer<PositionsStatus>(runPositions);

/** Resolves when no layout is running or queued; asks for none (tests, shutdown). */
export function positionsSettled(): Promise<void> {
  return positionsJob.idle();
}

async function runPositions(): Promise<PositionsStatus> {
  const database = getDatabase();

  const record = (
    ok: boolean,
    error: string | null,
    positioned: number,
    total: number
  ): PositionsStatus => {
    lastPositionsStatus = { ok, at: nowEpoch(), positioned, total, error };
    return lastPositionsStatus;
  };

  try {
    // ORDER BY, on both queries, because the layout is only stable for a stable INPUT ORDER.
    // ForceAtlas2 seeds from insertion order, so the same graph fed in a different order comes back
    // as the same map ROTATED - every distance preserved, every coordinate different. A bare
    // `SELECT` has no guaranteed order in SQLite: rowid order is what a table scan happens to give,
    // and `scripts/rebuild-db.js` is exactly the operation that renumbers rowids. Without this the
    // whole star map turns on a rebuild, with no data change, and every student's star moves.
    const nodeIds = (
      database.prepare('SELECT id FROM people ORDER BY id').all() as { id: string }[]
    ).map((r) => r.id);
    const nodeSet = new Set(nodeIds);
    const edgeRows = database
      .prepare('SELECT source_id, target_id FROM relationships ORDER BY source_id, target_id')
      .all() as {
      source_id: string;
      target_id: string;
    }[];
    const edges: [string, string][] = [];
    for (const e of edgeRows) {
      if (nodeSet.has(e.source_id) && nodeSet.has(e.target_id)) {
        edges.push([e.source_id, e.target_id]);
      }
    }

    console.debug(
      `[Positions] Computing layout for ${nodeIds.length} people, ${edges.length} links...`
    );
    const started = performance.now();
    const positions = await layoutOffThread(nodeIds, edges);

    // Written beside, then renamed over: a reader sees the old file or the new one, never half.
    const file = path.join(process.cwd(), 'database', 'positions.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(positions));
    fs.renameSync(tmp, file);

    const status = record(true, null, Object.keys(positions).length, nodeIds.length);
    console.debug(
      `[Positions] Done: ${status.positioned}/${status.total} nodes positioned in ${Math.round(performance.now() - started)} ms`
    );
    return status;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[Positions] Layout failed: ${message}`);
    let total = 0;
    try {
      total = (
        database.prepare('SELECT COUNT(*) AS n FROM people').get() as {
          n: number;
        }
      ).n;
    } catch (countError) {
      console.error('[Positions] people count failed:', countError);
    }
    throw Object.assign(new Error(message), {
      status: record(false, message, 0, total),
    });
  }
}
