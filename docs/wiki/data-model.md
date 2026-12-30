# Data model

Sky stores everything in one SQLite file, `database/sky.db`, accessed through
`bun:sqlite` in `src/lib/server/database.ts`. The schema is `schema.sql`
(version 4.0); on first boot `getDatabase()` applies it if the `people` table is
missing, with an inline fallback schema baked into the code.

## Live tables

### `people`

One row per person, whether or not they have an account (see
[identity-model.md](identity-model.md)).

| Column                     | Notes                                                                 |
| -------------------------- | --------------------------------------------------------------------- |
| `id` TEXT PK               | account: the Authentik `sub`; placeholder: `prenom.nom[.promo][.idx]` |
| `first_name`, `last_name`  | display form "Prenom" / "NOM"                                         |
| `level` INTEGER            | promotion = year of entry (SSO `promo` claim); nullable               |
| `auth_sub` TEXT            | Authentik sub; `NULL` for placeholders                                |
| `email`                    | LEGACY, always NULL: no longer requested, written or read (2026-10)   |
| `formation`                | from the SSO; drives the ICM gate                                     |
| `role` TEXT                | `'user'` \| `'admin'`, default `'user'`                               |
| `last_login` INTEGER       | epoch of last SSO login                                               |
| `created_by` TEXT          | id of the person who created a placeholder                            |
| `created_at`, `updated_at` | timestamps                                                            |

A **partial unique index** `idx_people_auth_sub ON people(auth_sub) WHERE
auth_sub IS NOT NULL` enforces one account per record while allowing many
placeholders with `NULL`. Indexes on `level`, `last_name`, `first_name` back
searches; `idx_people_name_order (last_name, first_name, id)` serves the administration list's keyset
order (created at open on an existing database, additive).

### `relationships`

The directed godparent graph. `source_id` is the godparent (parrain),
`target_id` the godchild (fillot).

| Column                        | Notes                                     |
| ----------------------------- | ----------------------------------------- |
| `id` INTEGER PK               | autoincrement                             |
| `source_id`, `target_id` TEXT | FK to `people(id)`, `ON DELETE CASCADE`   |
| `type` TEXT                   | `'parrainage'` (official) or `'adoption'` |
| `created_at`                  | timestamp                                 |

`UNIQUE(source_id, target_id, type)` prevents exact duplicates. The rule the code keeps is
stronger - one edge per `(source, target)` pair whatever its type, never a self-link - and since
2026-11-29 the schema holds it too: the unique index `idx_relationships_pair` on
`(source_id, target_id)`. `schema.sql` carries it for a new database; an existing one gets it from
`ensureOneLinkPerPair` at open, the lazy-migration pattern of `merge_log`. A database that still
holds a pair linked twice does NOT crash at startup: each such pair is logged as an error naming
its link rows and types, the index waits, and the next open retries once the rows are repaired.
`addParrainage`, `mergePeople` and the bulk primitive `createRelationship` keep the rule in code,
and `check-db-integrity.js` refuses an imported file that breaks it (the one pair production held,
repaired 2026-11-29, came from a bulk import of 2026-09-27). The business rules
(maxima 1/1/3/2, no cycle) are enforced in code, not by the schema; see
[godparent-graph.md](godparent-graph.md).

### A missing database in production

`getDatabase` refuses to create a missing `sky.db` when `NODE_ENV` is `production`
(`MissingDatabaseError`): there, `scripts/init-db.js` creates it before the server starts (Dockerfile
`CMD`, `start:prod`). This guards ONLY a file lost while the server runs - a restart re-runs
`init-db.js`, which would create an empty database without complaint. Development and tests create
it on open.

### `sessions` and `pending_links`

- `sessions(token PK, person_id FK, expires_at, created_at)` - opaque login
  sessions (7-day tokens). Replaces the former separate `auth.db`.
- `pending_links(token PK, sub, first_name, last_name, level, formation,
  role, expires_at, created_at)` - SSO identities waiting for the user to pick a
  record on `/auth/link` (ambiguous login).

Both are swept of expired rows on each login.

### Full-text search

There is deliberately no full-text search table. `people_fts` (FTS5) and its
three sync triggers were dropped on 2026-08-26: the reader had already moved to
the `personMatchScore` scorer, so the index was written on every mutation and
queried by nothing. See [matching-and-search.md](matching-and-search.md).
Note that the primary user-facing search does not rely on FTS; it uses the
tolerant scorer in `format.ts` (see [matching-and-search.md](matching-and-search.md)).

### `onboarding`

`onboarding(person_id PK, opened, godparent_seen, tour_state, updated_at)`, one row per account
that touched the first-login wizard, `ON DELETE CASCADE` from `people`. Created lazily in
`getDatabase()`. See [onboarding.md](onboarding.md).

### `ignored_merge_pairs`

Created lazily in `getDatabase()` (no migration needed):
`ignored_merge_pairs(a_id, b_id PRIMARY KEY)` with the canonical order `a_id <
b_id`. Records merge suggestions an admin chose to ignore so they stop resurfacing.

### `merge_log`

Created lazily in `getDatabase()` like the table above:
`merge_log(id, merged_by, removed_id, kept_id, merged_at)`. One row per admin merge, written in
the merge's own transaction by `mergePeople`: the `people.id` of the admin who decided, the fiche
that was removed and the one that was kept. Ids only. Nothing reads it in the application; it is
what answers "who merged this fiche away, and when". A merge that names a fiche that does not exist
throws inside the transaction and writes nothing (the route answers 404). Rows are kept for the
life of the database: nothing purges them, and they hold no name.

### `metadata`

Key/value store holding `schema_version` and `last_migration`.

## Dormant tables

`associations` remains in the schema for history but is no longer written by
Sky. Current clubs and former clubs come from Canari at read time (see
[integrations.md](integrations.md)).

`people.bio`, `people.image_url` and the whole `external_links` table were
DROPPED on 2026-08-26 by `scripts/migrate-drop-profile-columns.js`, after
measuring the production base: 0 non-empty `bio` out of 725, 0 row in
`external_links`, and 725/725 `image_url` holding the same literal
`"default.jpg"` that no read path could ever use (the only reader required
`startsWith("http")`).

## `positions.json`

The star-map layout is not in SQLite. `recalculatePositions()` computes a
`{ id: {x, y} }` map with the in-process ForceAtlas2 layout (see
[godparent-graph.md](godparent-graph.md)) and writes
`database/positions.json`. The frontend fetches it via `GET /api/positions`; any
person missing from it is scattered deterministically client-side so no star is
ever hidden.

## Maintenance scripts

`scripts/` holds unbundled Node scripts run outside the app process:
`init-db.js` (apply schema), `migrate-*.js` (idempotent `ALTER`/`CREATE`),
`rebuild-db.js`, `rebuild-fts.js`, `check-db-integrity.js`,
`update-positions.js`. The production start chains the migrations before
launching the server (see [deployment.md](deployment.md)).
