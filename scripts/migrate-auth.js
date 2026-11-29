/**
 * Migration BDD : identite SSO Authentik dans `people` + table `sessions`.
 *
 * Idempotente (rejouable a chaque demarrage du conteneur, apres init-db).
 * Ajoute les colonnes d identite a `people`, l index unique sur auth_sub, et cree
 * la table `sessions`. Remplace l ancienne base auth.db.
 */
import { Database } from 'bun:sqlite';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// The live database by default; the admin import passes the staged file it must vet first.
const dbPath = process.argv[2] ?? path.join(__dirname, '../database/sky.db');

if (!fs.existsSync(dbPath)) {
  console.error('[migrate-auth] Database not found at', dbPath);
  process.exit(1);
}

const db = new Database(dbPath);

/**
 * Ajoute une colonne si absente.
 *
 * L idempotence se lit dans le schema (`PRAGMA table_info`), pas dans le TEXTE du
 * message d erreur. La version precedente attrapait l echec et cherchait
 * "duplicate column name" dedans : une distinction portee par de la prose, que le
 * changement de pilote (better-sqlite3 -> bun:sqlite) suffisait a faire tomber en
 * silence, transformant une migration rejouable en echec fatal au demarrage.
 */
function addColumn(table, definition) {
  const name = definition.split(/\s+/)[0];
  const present = db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((column) => column.name === name);
  if (present) {
    console.log(`[migrate-auth] Colonne ${table}.${name} deja presente.`);
    return;
  }
  db.prepare(`ALTER TABLE ${table} ADD COLUMN ${definition}`).run();
  console.log(`[migrate-auth] Colonne ${table}.${name} ajoutee.`);
}

try {
  // Colonnes d identite SSO sur people.
  addColumn('people', 'auth_sub TEXT');
  addColumn('people', 'formation TEXT');
  addColumn('people', "role TEXT NOT NULL DEFAULT 'user'");
  addColumn('people', 'last_login INTEGER');
  addColumn('people', 'created_by TEXT');

  // Un seul compte Authentik par fiche (NULL non contraints).
  db.prepare(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_people_auth_sub ON people(auth_sub) WHERE auth_sub IS NOT NULL'
  ).run();

  // Table sessions (remplace auth.db).
  db.prepare(
    `CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE CASCADE
    )`
  ).run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_person ON sessions(person_id)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)').run();

  // Table pending_links (ecran de choix de liaison au login).
  db.prepare(
    `CREATE TABLE IF NOT EXISTS pending_links (
      token TEXT PRIMARY KEY,
      sub TEXT NOT NULL,
      first_name TEXT,
      last_name TEXT,
      level INTEGER,
      formation TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      expires_at INTEGER NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`
  ).run();
  db.prepare(
    'CREATE INDEX IF NOT EXISTS idx_pending_links_expires ON pending_links(expires_at)'
  ).run();

  console.log('[migrate-auth] Migration terminee.');
} catch (error) {
  console.error('[migrate-auth] Echec de la migration:', error);
  process.exit(1);
}
