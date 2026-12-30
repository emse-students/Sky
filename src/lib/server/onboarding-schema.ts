/**
 * The DDL of the `onboarding` table, in ONE place: `getDatabase()` runs it on an existing
 * database, and `database/schema.sql` carries the same statement for a new one
 * (`tests/onboarding.bun.ts` fails when the two drift). The row follows its fiche on a re-key
 * (`rekeyPerson`) and dies with it (cascade).
 */
export const ONBOARDING_DDL = `CREATE TABLE IF NOT EXISTS onboarding (
  person_id TEXT PRIMARY KEY,
  opened INTEGER NOT NULL DEFAULT 0,
  godparent_seen INTEGER NOT NULL DEFAULT 0,
  tour_state TEXT NOT NULL DEFAULT 'pending',
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE CASCADE
)`;
