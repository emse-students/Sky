# Godparent graph

The godparent graph is the one thing Sky owns. It is a directed graph over
`people`: an edge `source -> target` means `source` is the godparent of `target`
(parrain -> fillot). Each edge has a `type`, `'parrainage'` (official) or
`'adoption'`. All business rules live in `src/lib/server/database.ts`.

## Relation rules

`addParrainage(sourceId, targetId, kind, acknowledged = [])` is the single entry point for
creating a link. It enforces, in order, throwing a typed `RelationError` on the first hard
violation:

1. `INVALID_KIND` - `kind` is not `'parrainage'`/`'adoption'`.
2. `SELF` - a person cannot be their own godparent.
3. `NOT_FOUND` - both records must exist.
4. `DUPLICATE` - no existing edge (of any type) already links the two.
5. `MAX_FILLOT` - the godparent is under the per-type godchild cap.
6. `MAX_PARRAIN` - the godchild is under the per-type godparent cap.
7. `CYCLE` - adding the edge must not create a cycle.
8. `PROMO_UNKNOWN` - both promotions must be known (a `null` level blocks the link). HARD.
9. `PROMO_ORDER` - the godchild is OLDER than the godparent. **WARNING** (`RelationWarning`).
10. `PROMO_GAP` - the godchild is more than `MAX_PROMO_GAP` (3) years younger. **WARNING**.

The SAME promotion is valid and raises nothing (owner, 2026-11-27: "change la regle pour que 2025
puisse aller avec 2025"). Rules 1-8 are hard refusals; 9 and 10 are warnings (owner, 2026-11-27:
"on peut afficher un avertissement plutot qu'une interdiction pour les cas limites, histoire de
pas bloquer le futur"), and ANYONE allowed to create the link may confirm them.

### The 1 / 1 / 3 / 2 caps

```
MAX_PARRAINS = { parrainage: 1, adoption: 1 }   // incoming (godparents of a person)
MAX_FILLOTS  = { parrainage: 3, adoption: 2 }   // outgoing (godchildren of a person)
```

So a person has at most one official godparent and one adoption godparent, and at
most three official godchildren and two adoption godchildren. Counts come from
`countIncoming` / `countOutgoing`, filtered by `type`.

### Cycle detection

`canReach(fromId, toId)` does a BFS following `source -> target` edges. Adding
`source -> target` would create a cycle iff `target` can already reach `source`,
so `addParrainage` rejects when `canReach(targetId, sourceId)` is true.

### Promotion rules

`checkPromoPair(parrainLevel, fillotLevel)` is the pure validator in `promo.ts`: it returns
`'PROMO_UNKNOWN'` (hard), a `PromoWarningCode` (`'PROMO_ORDER'` when the godchild is older,
`'PROMO_GAP'` when more than `MAX_PROMO_GAP` (3) years younger; mutually exclusive) or `null`.
`isPromoWarningCode` is the type guard. The rule applies to both link kinds. `level` is the
promotion, i.e. the year of ENTRY (the SSO `promo` claim).

#### The warning contract

A warning is not a refusal and not an error message to parse:

1. `POST /api/relationships` without acknowledgement: `addParrainage` throws `RelationWarning`
   (a `RelationError` subclass; consumers use `instanceof`, never the message). NOTHING is written
   (a new star created in the same request is rolled back with it). The route answers HTTP `409`
   `{ warning: true, code: 'PROMO_ORDER' | 'PROMO_GAP', error: <localized message> }`.
2. The client (`AddRelativeModal.svelte`, `postRelation`) shows `error` in the app's
   `confirmDialog` (title `rel_warn_title`, button `rel_warn_confirm`, "Creer quand meme").
3. On yes it re-sends the SAME body plus `confirm: ['PROMO_GAP']`. The server re-derives the
   verdict from the real promos and creates the link only if every warning it finds is listed in
   `confirm`; a stale or wrong code (promo edited in between, another warning) warns again, and
   unknown values in `confirm` are dropped. Hard refusals ignore `confirm` entirely and keep the
   `{ error, code }` shape without `warning`.

#### Every path that creates or moves a link

- `POST /api/relationships` (existing target and new star, via `addParrainage` and
  `createPlaceholderAndLink`): all rules, acknowledgement accepted, as above. The only user path.
- `mergePeople` (admin merge): re-points existing edges with `UPDATE`, no rule check on caps or
  promos, an ADMIN path that may bypass; it creates no new relationship between two people. It DOES
  keep rule 4 and the no-self-link rule (`moveLinksOnMerge`, 2026-11-29): when a moved edge lands on
  a pair already held (by the survivor, or by a legacy double on the removed fiche), ONE survives -
  the parrainage outranks the adoption whichever fiche held it, and at equal rank the edge already
  there stays; rows are read in `id` order. An edge between the two merged fiches is dropped.
  Before, only an exact `(source, target, type)` repeat was dropped (by catching the `UNIQUE`
  violation), so two fiches of one person given the same godparent with different kinds left that
  pair twice - and the person sheet, keyed by the godparent's id, threw `each_key_duplicate` and drew
  nothing. The sheet now keys a link by `relationKey` = `(id1, id2, type)`, the table's own identity,
  and `check-db-integrity.js` reports a pair linked twice or a self-link.
- `createRelationship` (bulk tooling primitive, used by no route): no promo, cap or cycle check, but
  it skips, with a warn, a link whose pair is already held in any type, and a self-link.
- `POST /api/admin/import` (a whole database file, `src/lib/server/database-import.ts`): the upload
  is staged as `sky.db.import-<ms>` beside the live file and migrated, prepared and vetted THERE (the
  scripts take its path as their argument), so requests served meanwhile keep reading the live
  database. Preparing sets the rollback journal and the `metadata.rebuild_v1_done` mark:
  `scripts/rebuild-db.js` runs at EVERY container start and empties people, relationships and
  associations once on a database without that mark (the one-off blank start of the v1
  reconstruction), so an imported file without it went live and was wiped at the next restart. An
  import is the admin choosing the data Sky serves now, never a pre-v1 base to discard, so the mark
  is set rather than the file refused; `check-db-integrity.js` then refuses any file still without
  it, and a file holding a pair linked twice or a self-link. A refused file and its journals are
  deleted and the live database was never touched; the admin is told why (422 `invalid` or
  `stray_wal`). A vetted file is swapped in after the handle is closed (`close(true)`: the default
  close is deferred and kept the old file open): the backup is a hard LINK to the live file, then
  ONE atomic rename puts the staged file over the live path, so `sky.db` is never missing - if the
  rename throws, the live file is untouched. A `sky.db-wal` still there after the close refuses the
  swap (`getDatabase` sets `journal_mode = DELETE`, so Sky never leaves one). The three newest
  `sky.db.backup-<digits>` are kept, older ones deleted, a hand-named backup never. The reopen runs
  `ensureOneLinkPerPair` like any start. `tests/admin-import.bun.ts`.
- `PUT`/`DELETE /api/relatives/[id]` and the admin people routes edit identities or delete
  records and edges; they never create a link.

Separately, promotions entered by users are range-checked at creation:
`isValidPromo(level)` accepts `null` (unknown) or an integer `>= MIN_PROMO`
(1816, the school's founding year). It guards the star-creation and edit
endpoints (`POST /api/relationships`, `PUT /api/relatives/[id]`, and the admin
people routes), which return `m.api_promo_invalid` with HTTP `400` on a typo.

### Error surfacing

`RelationError.message` is a localized Paraglide string (`m.rel_err_*()`),
rendered in the request locale thanks to the paraglide hook (see
[architecture.md](architecture.md)). The `POST /api/relationships` handler
returns it as `{ error, code }` with HTTP `409`, so the client can show the
message directly and branch on the machine `code`. Soft promo rules add `warning: true`, see
above.

## Families

A "family" is a connected component of the godparent graph, treated as
undirected. `isSameFamily(aId, bId)` runs a BFS over both incoming and outgoing
edges and returns true when `b` is reachable from `a` (or they are the same id).

Families are the authorization unit for editing: a user may edit the entourage of
any node in their **own** family, not just their own node. Admins may edit
anyone.

## The entourage editor

The tree editor (`tree/` page + `AddRelativeModal.svelte`) is backed by these
endpoints:

- **`GET /api/entourage?id=`** - the direct entourage of a person: incoming
  `parrains` and outgoing `fillots`, plus `maxParrains`/`maxFillots` (to draw the
  right number of empty slots) and `canEdit` (admin, or same family). Defaults to
  the signed-in user.

- **`POST /api/relationships`** - add a link. The body carries `type`, `role`
  (`parrain`|`fillot`, whose end the other person is on), a `centerId` (defaults
  to self; must be self, same-family, or admin), and either an existing
  `targetId` or a `newPerson`. Creating a `newPerson` requires a promo and does a
  dedup pass (`findPeopleByName`): on a name collision it returns `409
  needsConfirmation` with candidates, unless `confirmCreate` is set, in which case
  it calls `createPlaceholderPerson`. On success it recomputes positions in the
  background.

- **`DELETE /api/relationships`** - remove a link by `relationshipId`, allowed
  when either endpoint is in the user's family (or admin).

- **`PUT`/`DELETE /api/relatives/[id]`** - edit or delete a **placeholder**'s
  identity from the tree. `updatePlaceholderIdentity` is a no-op on a linked
  record: an account's identity is owned by MiConnect. Deleting a placeholder
  removes it and cascades its edges.

## Merge suggestions

Because placeholders and accounts are added independently, duplicates happen.
`getMergeSuggestions(limit)` proposes likely duplicate pairs for the admin
dashboard:

- Skips pairs where **both** sides are real accounts (not mergeable).
- Prunes on sorted-token name length, then on promo compatibility (equal, unknown
  on one side, or within 3 years - a data-entry slip, or a legacy record carrying
  the graduation year instead of the entry year).
- Keeps pairs whose `nameDistance` (tolerant to typos and last/first inversion,
  see [matching-and-search.md](matching-and-search.md)) is within
  `NAME_MATCH_MAX_DISTANCE` (2).
- Excludes pairs the admin has ignored (`ignored_merge_pairs`).

Sorted by ascending distance, ties in roster order. **Cost (measured 2026-11-29, 4000 people, a
generated database): the pairwise scan held the single event loop for ~4.5 s, so the admin people list
and the relationship list - 2-5 ms each on their own - answered after it, which is the ~2 s the
admin page showed.** The scan now normalizes each name once, visits only the length window,
and uses a banded `levenshteinWithin` that stops after a few characters (~0.3 s cold), and its result is
cached on (handle, SQLite `total_changes()`): any row written on the handle - a merge, a new star, an
ignored pair - changes the counter, and a reopened handle (admin import) is a new key, so the list is
never stale and a TTL decides nothing. `tests/merge-suggestions.bun.ts` pins both the equivalence with
the naive definition and the invalidation. The admin can merge a pair (`mergePeople`, keeping
the graph, the linked record surviving) or ignore it (`ignoreMergePair`).

## Graph layout

Positions are computed in-process by `src/lib/server/positions.ts`
(`layoutGraph(nodeIds, edges)`), a pure, dependency-light, deterministic
function:

1. Each connected component of >= 2 people is laid out with **ForceAtlas2**
   (graphology) from a circular seed, recentered on its centroid, and rescaled so
   the average edge length equals `TARGET_EDGE_LENGTH` (180). Iterations scale
   with component size (200 / 400 / 600).
   Then the component's crossings are removed by **local repair** (`untangle.ts`, below).
2. The families nest into one **compact galaxy** (`galaxy.ts`, `packFamilies`, owner 2026-12-09):
   on a grid of `CELL` (90) units, a family's footprint is the cells its stars AND links cover;
   biggest first, each family takes the free spot nearest the centre, trying 8 rigid rotations
   there, and reserves its footprint grown by `MARGIN_CELLS` (5 cells, 450 units). No link can
   cross another family's, and the small families settle in the big one's hollows.
3. Lone people (no link) are **sown in the gaps** (`sowLoneStars`): on a free cell inside the
   galaxy's radius, at least two cells (one link) from any family and one from each other, the
   cell picked by a stable hash of their id; the band widens past the rim only when no gap is left.

**Why not circles (until 2026-12-09).** Each family was packed as the circle enclosing it. The big
family's circle was blown up by one long arm, so every other family had to sit outside it: an empty
ring around the centre, holes between chain-shaped families whose circles were far bigger than
their shapes, and the lone stars scattered 2500 to 8500 units past the rim. On the production graph
of 2026-12-09 (1904 people, 97 families, 101 lone people) the sky was 43,600 units across; packed by
silhouette it is about 15,000, with no crossing between families. Two margins were tried on it: at
2 cells the sky was one dense cluster, at 7 every family stood apart; 5 keeps it open and still
lets families nest. Packing takes about 60 ms; the families' own ForceAtlas2 is the cost.

Determinism (hash-based scatter, fixed iteration counts) means repeated runs on
the same graph are stable.

### Removing crossings (2026-12-08)

ForceAtlas2 gives the map its organic look but nothing in it forbids two links from crossing:
measured on production on 2026-12-08, 99 of the 100 families are trees with none, and the one large
family (753 people, 761 links, 9 cycles closed by adoptions) had 15. Every family is **planar**
(networkx and `isPlanar` agree), so a drawing with no crossing exists for each.

Two ways were tried; the owner chose the second (2026-12-08):

- **Redraw from a planar embedding** (left-right test, de Fraysseix-Pach-Pollack grid drawing,
  then a force relaxation whose every move is refused if it creates a crossing): zero crossings by
  construction, but the result stayed geometric - stretched cycles and crushed branches - and three
  attempts did not bring it back to the organic look. Abandoned, code deleted.
- **Repair the ForceAtlas2 drawing locally** (`untangle.ts`): for each crossing, each of the four
  stars is tried alone, or carried with its branch (the side of a bridge link, at most a quarter of
  the family), translated (16 directions, 0.1 to 4 link lengths) or turned around its anchor; the
  move removing the most crossings is applied, never one that lands within 0.3 link of another
  star. Only a move that STRICTLY lowers the count is applied, so the loop ends after at most as
  many moves as there were crossings. The count of a candidate is exact: under a rigid move only
  links with one end moved change relation to the other moved links. On production: 15 -> 2, the
  look kept, the layout ~0.7 s slower (2.6 s for 1760 people).

The repair runs on the event loop after every graph edit, and each move rescans every pair of
links, so it stops after `MAX_MOVES` (64; production needs about ten): a family drawn with hundreds
of crossings costs a bounded time, not tens of seconds. The final count is taken again on the
finished drawing; a disagreement with the moves' own count is logged at `error` (a defect in the
exact count, never a fact about the family).

What remains is logged at `warn` with the facts that name its cause: whether the repair hit its
move limit or found no further move, and whether the family is **planar** (zero was reachable: the
two left in 2026-12 are cycles of four drawn as a bow tie, which no single move untwists) or **not
planar** (no drawing has zero). The planarity test recurses once per level of its search, so a
family deep enough to exhaust the stack loses only that verdict ("too deep to test"), never its
layout. `tests/untangle.test.ts` pins the count, the repair on drawings with cycles, determinism,
and the planarity verdicts (Petersen and a subdivided K3,3, which the edge count alone cannot
refuse).

`recalculatePositions()` (in `database.ts`) reads the graph, runs `layoutGraph` ON A WORKER THREAD
(`positions-worker.ts`, never on the event loop: see [performance.md](performance.md)), writes
`database/positions.json` (temp file, then rename: a reader sees the old or the new file, never half)
and records a `PositionsStatus`
(`ok, at, positioned, total, error`) retrievable via `getPositionsStatus()`. It
rejects with a detailed error rather than failing silently, because the map only
shows positioned nodes. It is triggered:

- in the background after any graph edit (`POST /api/relationships`);
- when a new account record is created at login;
- on demand from the admin dashboard (`POST /api/admin/positions/recalc`).

Requests are single-flight and coalesced (`coalescer.ts`): one run in flight, a burst of writes joins
ONE more run that reads the graph when it starts, so the last write is always in the last run. Each
family's drawing is cached in the worker by its signature (people + links), so a write redraws only
the family it touches; the packing of the whole sky is rerun (about 0.35 s at 1900 people). Reads keep
serving the last complete `positions.json` meanwhile.

The frontend additionally scatters any node still missing from `positions.json`,
so a lagging or failed recompute never hides a star (see
[frontend.md](frontend.md)).
