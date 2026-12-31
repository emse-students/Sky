# Deployment

Sky runs as a single Docker container (SvelteKit `adapter-bun`, Bun runtime) on
port `3001`, behind a reverse proxy that terminates TLS for `sky.emse.fr`. The
image is built and published to GHCR by the CD. This page is the operational
summary; [MIGRATION.md](../../MIGRATION.md) is the authoritative, checklist-style
runbook for cloning Sky onto a new server and must be kept in sync when the
procedure changes.

## Topology

| Element | Detail                                                                                |
| ------- | ------------------------------------------------------------------------------------- |
| Runtime | Docker container `sky`, Bun, port 3001                                                |
| Data    | `database/` mounted as a volume: `sky.db` + `schema.sql` + generated `positions.json` |
| Image   | `ghcr.io/emse-students/sky:latest` (built by CD)                                      |
| CD      | `.github/workflows/deploy.yml`, called by `release.yml` only: build-image -> deploy   |
| Target  | repository variables `SKY_RUNNER_LABEL` (the box's runner) + `SKY_DEPLOY_DIR`         |
| Backups | `scripts/backup.sh`: local archive + offsite mirror over SSH (cron)                   |

Bun, not Node, is the runtime, and the reason INVERTED on 2026-08-27. It used to be
Node because `better-sqlite3` was a native module the unbundled maintenance scripts
loaded and Bun could not (oven-sh/bun#4290). The driver is now `bun:sqlite` - a Bun
builtin - so those same scripts can no longer run under Node at all. The graph layout
is TypeScript in-process (`positions.ts`), so there is no Python dependency at runtime.

`bun run build` is `bun --bun vite build` followed by `bun build src/lib/server/positions-worker.ts
--target=bun --outfile=build/positions-worker.js`: the layout worker is a bundled file next to the
server (the runtime image holds no `src/`), loaded from `build/` when `NODE_ENV=production`.
The first half of the line, and the `--bun` is load-bearing: Bun honours
a bin's node shebang, so a plain `vite build` runs Vite under Node and SSR then fails to
resolve `bun:sqlite` with `ERR_UNSUPPORTED_ESM_URL_SCHEME`.

## Startup sequence

`start:prod` (package.json) chains the idempotent maintenance scripts before
launching the server:

```
bun scripts/init-db.js                    # apply schema if the DB is empty
bun scripts/migrate-auth.js               # auth_sub/email/formation/role/last_login + sessions/pending_links
bun scripts/rebuild-db.js
bun scripts/migrate-drop-dead-schema.js   # drop bio/image_url/external_links, null the legacy email columns
bun build/index.js
```

The migrations use `PRAGMA table_info` guards and `CREATE TABLE IF NOT EXISTS`, so
re-running them is safe. The chain runs under `set -e`: it used to be joined by
`|| true`, which made a FAILED migration indistinguishable from a successful one
and started the server against a half-migrated database. A migration that fails
now stops the container, and the deploy's health check reports it.

## Configuration

The CD generates `.env` from GitHub repo secrets. Non-secret values have defaults
in `docker-compose.prod.yml`.

| Variable                  | Required     | Role                                                      |
| ------------------------- | ------------ | --------------------------------------------------------- |
| `MICONNECT_CLIENT_ID`     | yes          | Authentik OIDC client for the Sky app                     |
| `MICONNECT_CLIENT_SECRET` | yes          | Authentik OIDC secret                                     |
| `MIGALLERY_API_KEY`       | yes          | MiGallery avatar API access                               |
| `SKY_ADMIN_SUBS`          | no           | Comma-separated Authentik subs bootstrapped as admin      |
| `MICONNECT_BASE_URL`      | no           | Authentik base; default `https://miconnect.emse.fr`       |
| `MIGALLERY_API_URL`       | no           | MiGallery base; default `https://gallery.mitv.fr`         |
| `CANARI_API_URL`          | no           | Canari base; default `https://canari.emse.fr`             |
| `CANARI_API_KEY`          | for profiles | Read the inbound Canari profile API                       |
| `SKY_API_KEY`             | for outbound | Protects `/api/external/entourage/*` (Canari presents it) |
| `CANARI_HANDOFF_ISSUER`   | no           | Canari handoff issuer; default `https://canari.emse.fr`   |
| `CANARI_HANDOFF_JWKS`     | no           | Its keys; default `<issuer>/api/auth/handoff/jwks`        |

The three MiConnect/MiGallery secrets are mandatory (the CD fails without them), and so are the
three backup destinations `BACKUP_DIR`, `BACKUP_SSH_HOST` and `BACKUP_SSH_PATH`, which go to
`scripts/backup.env` rather than `.env` ([Backups](#backups)).

### Authentik app requirements

The Sky app in Authentik must register the redirect URI
`https://sky.emse.fr/auth/callback` (and, while the old name still redirects, `https://sky.mitv.fr/auth/callback`
beside it - both registered since 2026-09-28) and expose the claims used by the login flow
(`given_name`/`family_name` or the camelCase `firstName`/`lastName`,
`promo`, `formation`) via scopes `openid profile promo name formation`. All of Sky
is ICM-only; `SKY_ADMIN_SUBS` are the exception (see
[authentication.md](authentication.md)).

## Backups

The same shape as Canari's and le Cercle's backups (2026-09-25). The deploy user's cron runs
`scripts/backup.sh`, which takes a `VACUUM INTO` snapshot **inside** the container (`bun:sqlite`,
never a `cp` of the live file), writes `sky-backup-<timestamp>.tar.gz` with a manifest into
`BACKUP_DIR`, keeps 14 days, then mirrors the archive offsite over SSH (`BACKUP_SSH_HOST`,
`BACKUP_SSH_PATH`). The three destinations are repository secrets, written by the deploy into
`scripts/backup.env` beside the scripts; both scripts refuse to run without them
(`scripts/backup-config.sh`), so no host or path is named in this public repository.
The archive carries **two** files, and `sky.db` alone is NOT the whole state: `sky.db` (people,
relationships, sessions - a restore signs nobody out) and `positions.json` (the star map's layout,
recomputed on a mutation, never at start).

**The offsite copy is encrypted (2026-12-31)**, the design of Canari's backup (owner, 2026-12-03,
2026-12-24): `backup.sh` encrypts the archive with gpg to a PUBLIC key before the rsync, so the mirror
holds `sky-backup-<timestamp>.tar.gz.gpg` only. The host holds the public half
(`BACKUP_GPG_RECIPIENT_FILE`, written by the deploy from the repository variable
`BACKUP_GPG_RECIPIENT_PUB`, default `~/.config/sky/backup-recipient.pub`); the private half is held off
the host by the owner and is needed only to restore. It can encrypt and cannot decrypt, so a stolen
mirror or a stolen host gives no readable archive of the past nights. There is NEVER a plain fallback:
a missing, empty, private or malformed key stops the offsite copy and fails the run (the local archive
is already written, and stays plain: it is the fast restore). gpg runs in a container built from
`scripts/Dockerfile.gpg` (alpine + gnupg), so nothing is installed on the host. The database password
equivalents stay on the server (the same decision).

`scripts/restore.sh --yes` restores the newest local archive; `--offsite` takes the newest one on
the mirror and `--archive <path>` a given one. The source is always named on the command line:
it never falls back from local to offsite on its own. An encrypted archive (`--offsite`, or
`--archive` naming a `.gpg`) is decrypted into the scratch stage with the off-host private key, handed
over as a FILE for the length of the restore: `RESTORE_GPG_KEY_FILE` (and
`RESTORE_GPG_PASSPHRASE_FILE` when it has one), deleted afterwards. The cron lines are in
[MIGRATION.md](../../MIGRATION.md).

### The nightly restore test

`scripts/restore-test.sh` (cron, after the archive) opens the newest LOCAL archive in a throwaway
container made from the image Sky runs (never pulled; no network; read-only root; removed on every
exit path) and runs the application's own `scripts/check-db-integrity.js` on the restored `sky.db`:
every table and column the code reads, the `rebuild_v1_done` mark without which `rebuild-db.js` would
empty the base at the next start, no duplicate or self link, `PRAGMA integrity_check`. Then the
sentinel (`people` is not empty) and, when the archive has one, that `positions.json` parses. A
truncated tar or gzip fails earlier. It never touches the live database or container.

The verdict is `sky-restore-test.result` beside the archives, in the format of Canari's
`restore-test.result` (`epoch`, `archive`, `status=ok|failed`, `detail`; atomic, written on failure
too), so Canari's daily `backup-report.sh` can read it. The encrypted copy is not opened by the test
(its key is off the host on purpose); it tests the archive the copy is made from, before encryption.
Tests: `.github/scripts/tests/backup.test.sh` (fake docker, rsync and ssh; the real check script).

### The history was rewritten on 2026-09-27 - reclone rather than pull

Four SQLite files had been committed at some point and deleted later, so they were still in the
history of a PUBLIC repository: `auth.db`, `database/sky.db`, `database/sky.db.backup` and
`database/sky.db.backup-1769986797277`. They were removed from every commit with
`git filter-repo --invert-paths`, and every branch and tag was force-pushed while the `main`
ruleset was disabled for that one push; it was re-enabled right after, identical to before.
Main's tree did not change (same tree hash, same 264 commits), but **every SHA did**, so a clone
older than that day diverges from `origin` and must be recloned, never merged: a push from it
would bring the files back. `.gitignore` already covers all four names.

GitHub keeps the old commits reachable through the `refs/pull/*` refs of the 134 past pull
requests until its Support runs a garbage collection on request. The server holds no checkout
(it runs images), so nothing on it changed.

## Local development

```bash
bun install
bun run dev        # http://localhost:5173
```

Verification (matches CI and the pre-commit hook):

```bash
bun run check         # paraglide:compile + svelte-kit sync + svelte-check (0 errors)
bun run lint          # oxlint over the whole package, then oxvelte over src
bun run format:check  # oxfmt - there is no prettier here and no prettier config
```

There is no eslint and no prettier in this repository: `lint` is oxlint plus oxvelte, two Rust
binaries, and `format` is oxfmt. oxvelte is built from a PINNED revision by
`scripts/run-oxvelte.sh`, which every caller goes through, so a workstation and CI lint with the
same binary or with neither.

The Husky pre-commit hook runs all three. It used to run `lint && check` only, which let a commit
through that `ci.yml` then rejected on formatting - the gate a hook does not run is a gate you
meet after pushing. The lockfile is committed and CI installs `--frozen-lockfile`.

## Dependency updates, and the merge that reaches the server

Dependabot opens the pull requests (`.github/dependabot.yml`); **from there they are the same as
anybody's**. `arm-auto-merge.yml` arms GitHub's own auto-merge on every pull request in the
repository, and GitHub squash-merges each one the moment `CI passed` goes green.

**There is no sweep any more (deleted 2026-09-04).** `dependabot-auto-merge.yml` was ~300 lines on
an hourly cron: it enumerated the open Dependabot pull requests, decided for ITSELF whether each was
green, merged them with its own `gh pr merge`, and dispatched the deploy afterwards. Four mechanisms
where one belongs. It existed because a `pull_request` run raised by Dependabot **gets no secrets** -
GitHub runs it as if it came from a fork - so no App token can be minted in that context.
`pull_request_target` runs in the base repository's context, WITH its secrets, for every pull
request, which is what makes one file enough. It is safe on that trigger for one specific reason:
**it never checks the pull request out.**

**The deploy dispatch went with it, and that is a consequence rather than a loss.** A squash merge
made with `GITHUB_TOKEN` raises no `push` event - GitHub's anti-recursion rule - so `CI (Bun)` never
ran on the merge commit and `deploy.yml`'s `workflow_run` trigger never fired; the dispatch was the
compensation. An App-token merge raises the event, so CI runs on `main` and the deploy hears about
it the ordinary way.

**What went with the sweep that DID NOT work.** Its staleness gate refused to merge a head whose
check suite described gates `main` no longer carried, and the only way to lift that refusal was to
rebuild the branch - which no identity a workflow can mint may do. `PUT /pulls/{n}/update-branch`
writes a merge commit authored by `github-actions[bot]`, which parks the re-triggered run in
`action_required` and makes Dependabot refuse the branch for good; and `@dependabot recreate` is
answered _"Sorry, only users with push access can use that command"_ - **including when the caller
is a GitHub App**, measured ten times out of ten on emse-students/canari. An App INSTALLATION is not
an account with push access. _A gate whose only remedy is unavailable is a stop, not a gate._

The question it was trying to answer is answered elsewhere and better: `ci.yml` runs on
`push: main` as well as on `pull_request`, so a merge that breaks the trunk turns `CI passed` red ON
`main`, where somebody looking at the repository sees it, rather than being predicted per branch.

## Nothing deploys on a push - the release does

**Since 2026-09-04, and in every repository of the ecosystem** (user: _"Pour tous les repos, le push
sur main ne doit rien deployer, c'est la release qui le fait."_). A merge to `main` runs the CI and
stops there. The human gesture that ships is publishing a GitHub release:

```sh
gh release create v1.2.3 --generate-notes
```

`release.yml` then asks three questions, all of them in `.github/scripts/release-preflight.sh` so
they can be tested without a run - and they are, on both sides of every gate:

1. **Is the version a version?** A typo becomes a deployed image tag nobody can find again.
2. **Is the released commit on `main`?** Everything downstream reads the trunk.
3. **Did `CI passed` go green ON that commit?** Not "run the tests again" - they already ran on this
   exact tree, and running them a second time here is a second opinion that would decide a
   deployment: a flake would ship or block, and a suite that changed since the merge would be
   judging code it was not written for. **An absent check is refused too** - that is not a failure,
   it means nothing ever asked, and an absent measurement is not permission.

Only then does it call `deploy.yml`, which since the same day is a **library with no triggers of its
own** - it used to fire on `workflow_run` after the CI finished on `main`, which made every merge a
deployment. It is handed the commit the gates approved and the version they read, so what is built
is what was checked, and the image carries a `v<version>` tag alongside `latest`.

**So a merged fix is not a shipped fix**, and that is the deliberate cost. Dependency updates merge
themselves and then WAIT; what they wait for is somebody deciding this is the tree that ships. The
alternative - deploying whatever last merged - means production is whatever the last green pull
request happened to be, which nobody chose.

**The ceiling was EMPTY here, and that is a measured answer rather than an omission** - all three
candidates were closed by writing the test instead of refusing the update. A ceiling entry is never
a semver judgement: a break that stops the tree compiling is caught by the suite. It is a statement
that A TEST IS MISSING, and every entry has to name the test that retires it. Canari keeps a
`dependency-ceiling` job for the classes it genuinely cannot see the failure mode of; this
repository has none.

### The security pass gained the question it had never asked

`code-analysis.yml` had CodeQL, a secret scan and a quality gate - and **nothing that asks whether a
dependency this repository already ships has since been found vulnerable.** Canari, MiGallery and
the portal have audited theirs for months; the gap here was invisible because every other tick was
green. _A correct mechanism with no report is found by hand, a day late; a question nobody asks is
never found at all._ The `dependencies` job added on 2026-09-04 audits the tree and guards the
lockfile version that keeps Dependabot able to read it. It was measured clean before it was turned
on (`No vulnerabilities found (checked 327 packages)`), so its first red will be a real one.

**An npm outage is not a vulnerability.** `bun audit` exits 1 for
`POST .../advisories/bulk - 503` exactly as it exits 1 for a real advisory - that walled every merge
in Canari on 2026-09-03. `.github/scripts/audit-dependencies.sh` classifies once and answers with
three exit codes: `0` clean, `1` an advisory was named, `2` the registry never answered. What a `2`
costs is the caller's policy - a pull request tolerates it (a refusal whose only remedy is
unavailable is a stop, not a gate), the nightly pass fails on it (nothing is queued behind that run,
and its failure is the report saying this tree has gone a day unaudited). The unknown case fails
CLOSED, and `audit-dependencies.test.sh` asserts that direction against a fake `bun`, in the same
run that uses the script.

**A value reaches a workflow script through `env:`, never written into its text.** A `${{ }}`
expression inside a `run:` is substituted before the shell reads the script, so its value is read
as code; passed through `env:` it is data, and the script reads the variable. A tag name, an
event name, a login and a token all travel that way.
`.github/scripts/tests/workflow-expressions.test.sh` reads every workflow in CI and fails on an
expression found in a script; it first plants two in a sample, so its silence means something.

### One lesson from the year the sweep ran, kept because it outlives it

**Counting deliveries is the wrong question; read one log.** This repository's sweep was delivered,
ran, went GREEN and had never executed anything: the script landed without its executable bit,
`Permission denied` on every pull request, `merged 0`, six consecutive green passes. The step
swallowed a non-zero status by design so one unmergeable branch could not stop the sweep, and it
swallowed "the script could not run" with it. No count of runs would ever have found that.

**The lockfile stays at `lockfileVersion: 1`** - Dependabot cannot read v2, and bun 1.4.0 writes v2
for any lockfile it creates from scratch, with no flag to ask for v1. `bun install` and `bun update`
preserve the version they find, so a plain `bun install` can never break this.

**If it must be regenerated, regenerate it with `bunx --bun bun@1.3.14 install`**, never by deleting
it and running the local bun. 1.3.14 is the version Dependabot itself bundles
(`MAX_SUPPORTED_LOCKFILE_VERSION` 1) and it writes `lockfileVersion: 1` with `configVersion: 1`;
bun 1.4.0 then accepts the result under `--frozen-lockfile` with no changes. That is how
`configVersion` was moved from 0 to 1 here, after an earlier pass wrongly recorded it as unmovable.
A regeneration RE-RESOLVES the whole tree - this one shifted 209 lines - so run every gate against
the result (`check`, `lint`, `format:check`, `test`, `build`) before committing it.

## The App token is minted per step, with the permissions that step needs (2026-12-20)

`actions/create-github-app-token@v3` mints a token with EVERY permission the shared
`canari-auto-merge` installation holds unless a `permission-<name>:` input narrows it. Every mint
here therefore names what it needs, and `.github/scripts/tests/app-token-permissions.test.mjs` (a
step of `ci.yml`) fails on a mint that names none, so a new one cannot quietly inherit the whole
installation. The authoritative table, with the reasoning for the `workflows` scope, is in the Canari
wiki (`docs/wiki/cicd.md`, "The App token is minted per step").

| Mint                 | Why it mints                          | Inputs                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `arm-auto-merge.yml` | arms and disarms merges, reads checks | OWNER-ONLY FILE, not narrowed yet: it should get `permission-pull-requests: write`, `permission-contents: write`, `permission-checks: read` (+ `permission-workflows: write` only if merging a pull request that edits `.github/workflows/*` is refused without it; unmeasured). `PENDING_OWNER` in the test names it, and the test fails the day the file is narrowed so the entry is deleted with the fix |

This repository mints nowhere else (no release or scheduled mint).
