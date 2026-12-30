# First-login wizard

Owner decisions of 2026-12-30: an assistant at the first sign-in, **skippable at every step**,
then a **discreet reminder** while it is unfinished; never blocking.

## What it shows

| Step | Screen                       | Notes                                                                                                                                                                                                                                                                                                                                                     |
| ---- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Welcome + "Tes informations" | Name, promo and formation as MiConnect gave them, **read-only**: Sky never edits them and the wizard offers no edit.                                                                                                                                                                                                                                      |
| 2    | "Ta famille"                 | Godparents and godchildren: the existing `AddRelativeModal` (search an existing star, or create the missing one) over `POST /api/relationships`. **No write path of its own.** Official links only; adoption links stay in "Mon arbre". The add button is hidden once the official slots of that side are full (the server still owns the 1/1/3/2 rules). |
| 3-5  | Map tour                     | Three text screens: find yourself (target button), follow your family (focus), search someone.                                                                                                                                                                                                                                                            |

"Plus tard" (and the close button, and Escape) closes the wizard at once, whatever the step.
The wizard opens only for a signed-in person without a Canari-handoff session (that session may
change nothing), and only once the map has loaded.

## The rule (one implementation: `src/lib/onboarding.ts`)

State per **account**, stored server-side, so it is shown once across devices:
`opened`, `godparentSeen`, `tour` (`pending` | `completed` | `dismissed`).

- **Auto-open**: exactly once, when `opened` is false. Opening records `opened`.
- **`godparentSeen`** is recorded the moment step 2 is DISPLAYED - done or skipped, it was seen.
- **`tour`** becomes `completed` on "Terminer" at the last tour screen, `dismissed` on "Plus tard"
  while on a tour screen. A completed tour never turns into dismissed.
- **Reminder banner** (`needsReminder`): `opened` AND NOT (`godparentSeen` AND `tour != pending`).
  In words: it stays until the godparent step has at least been seen AND the tour is completed or
  dismissed. "Plus tard" on the last step does not by itself end the reminder unless the
  godparent step was seen too.
- **Resume** from the banner opens at the first unfinished half: the welcome step if the
  godparent step was never seen, else the first tour screen.
- The banner's own x hides it for the current page load only (nothing is stored); it comes back
  while the rule holds.

Events only ever move the state forward (`applyOnboardingEvent`); the client sends what happened
(`opened`, `godparent_seen`, `tour_completed`, `tour_dismissed`), never a state.

## Storage and endpoint

- Table `onboarding(person_id PK -> people ON DELETE CASCADE, opened, godparent_seen, tour_state,
  updated_at)`. Additive: created lazily in `getDatabase()` like `merge_log`, and carried by
  `schema.sql` for a new database. A merge or a deletion of the person takes the row with it.
- `GET /api/onboarding` returns the state plus the two verdicts (`autoOpen`, `reminder`); `POST`
  takes `{ "event": ... }`. Both need a session; the global gate already refuses a write from a
  handoff session. See [api-reference.md](api-reference.md).
- Code: `src/lib/onboarding.ts` (rule), `src/lib/server/onboarding.ts` (persistence),
  `OnboardingHost.svelte` (state, banner), `OnboardingWizard.svelte` (the screens).
- Tests: `src/lib/onboarding.test.ts` (rule), `tests/onboarding.bun.ts` (endpoint on a real
  database, `bun run test:db`).

## Decisions taken (reversible)

- **Existing accounts see the wizard once too**: there is no "first login" marker older than this
  table, so every account without a row gets it on its next visit. Flip by seeding a row for
  accounts that already have a link if that is too much.
- The tour is text and icons, not a spotlight on the live buttons: nothing to keep in step with
  the map's layout.
