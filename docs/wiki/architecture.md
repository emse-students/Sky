# Architecture

Sky is a single SvelteKit application: the same Node process serves the SSR
pages, the `/api/*` REST endpoints, and the SQLite access layer. There are no
separate backend services; the "backend" is `src/lib/server/*` called from
route handlers.

## Request lifecycle

Every request flows through `src/hooks.server.ts`, which composes three handles
with `sequence(...)`. Order matters:

```
sequence(paraglideHandler, sessionHandler, gateHandler)
```

1. **`paraglideHandler`** wraps the request in `paraglideMiddleware`. This binds
   the resolved locale (cookie / `Accept-Language`, default `fr`) to the
   server-side async context and injects it into `<html lang>`. Because it is
   first and wraps `resolve(event)`, `m.*()` renders in the correct language
   everywhere downstream: in SSR page loads, in `+server.ts` handlers, and deep
   inside `src/lib/server/database.ts` (e.g. a `RelationError` message). This is
   the pattern to reuse for any new server-side user-facing string.

2. **`sessionHandler`** reads the `sky_session` cookie, resolves it to a
   `people` row via `getSessionPerson`, and populates `event.locals.user`
   (a `SessionUser`) or `null`. It never redirects; it only resolves.

3. **`gateHandler`** enforces that all of Sky is ICM-only:
   - Public paths are allowed through (see below).
   - No session on a protected path -> `302 /auth/login` for pages, `401` JSON
     for `/api/*`.
   - A session whose `formation !== "ICM"` and `role !== "admin"` ->
     `302 /unauthorized` for pages, `403` JSON for `/api/*`. This is defense in
     depth; the OIDC callback already gates at login.

### Public paths

Defined in `hooks.server.ts`:

- Exact: `/` (the landing with the Login button) and `/unauthorized`.
- Prefixes: `/auth/`, `/api/health`, `/api/avatar/`, `/api/external/`.

`/api/external/` is not session-gated because it is a server-to-server API
protected by its own key (`SKY_API_KEY`); Canari calls it to render the close
tree on a profile page. `/api/avatar/` is public so `<img>` tags can load it.
The public landing (like Canari) avoids a silent re-login loop after logout: the
Authentik SSO session is not killed, so reconnecting is one click.

## Security headers and the content security policy

Every answer - a page, an API answer, a redirect - carries `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and `X-Frame-Options: SAMEORIGIN`. They are
written by the outermost handler of `src/hooks.server.ts` through `applySecurityHeaders`
(`src/lib/server/security-headers.ts`), which keeps a stricter value a route already set.
`Strict-Transport-Security` is the front's: it belongs to whatever terminates TLS.

The content security policy lives in `csp.config.ts`, read by `vite.config.ts` (SvelteKit adds
the nonce of each inline script it writes), in two stages:

- **enforced**: `frame-ancestors 'self'`;
- **observed for one release** (`Content-Security-Policy-Report-Only`): `default-src 'self'` and
  the directives beside it. Nothing is blocked. A browser posts each violation to
  `POST /api/csp-report` (public, stores nothing, bodies over 8 KB dropped), and `noteCspReport`
  logs it as `[CSP] would block: directive=... blocked=... page=... source=...` - once per distinct
  violation, then at its 10th, 100th... occurrence with the count; URLs lose their query and
  fragment. When a release's log is quiet, the observed directives move to `directives`.
  A reported value also loses every control character and white space, so it stays one field of
  one line, and every line the route writes passes `logCspLine`: at most
  `CSP_REPORT_LINES_PER_HOUR` (200) in a clock hour, then one line saying the bound was passed,
  then nothing until the next hour. The front's nginx `add_header` writes `X-Frame-Options` and
  `X-Content-Type-Options` too, so an answer can carry each twice with the same value; that is
  harmless.

`img-src` names Canari's origin (club logos come from its `/api/media/public/...`), derived from
`CANARI_API_URL` by `src/lib/server/canari-url.ts` - the same module the profile proxy uses. The policy
is baked at BUILD, so the image build receives the same variable (`ARG CANARI_API_URL`, passed by
`deploy.yml`). Bio images (Markdown from Canari) can point anywhere an author types; if the log shows
them, the answer is to stop rendering remote bio images, not to widen `img-src`.

Pinned by `tests/security-headers.test.ts`.

## Route map

```
src/routes/
├── +layout.server.ts        # exposes locals.user + canariUrl to the client
├── +page.svelte             # the star map (home)
├── unauthorized/            # ICM-only refusal page
├── auth/
│   ├── login/+server.ts     # GET -> start OIDC (state/nonce cookies + redirect)
│   ├── callback/+server.ts  # GET  <- Authentik return: gate, link, session
│   ├── logout/+server.ts    # GET/POST -> delete session + cookie
│   └── link/                # disambiguation screen (choose which record is you)
├── account/                 # self-service "fix my link" (relink)
├── admin/                   # dashboard, people manager (admin only)
└── api/                     # REST endpoints (see api-reference.md)
```

Server logic lives in `src/lib/server/`:

| File                                                         | Responsibility                                                                                     |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `database.ts`                                                | All SQLite access: people, relationships, sessions, linking, merge, positions recompute            |
| `oidc.ts`                                                    | Authentik OIDC flow (authorize URL, code exchange, userinfo, claims)                               |
| `positions.ts`                                               | Pure ForceAtlas2 layout of the graph, crossings then repaired by `untangle.ts`                     |
| `positions-worker.ts`, `positions-runner.ts`, `coalescer.ts` | The layout runs on a worker thread, single-flight and coalesced ([performance.md](performance.md)) |
| `untangle.ts`                                                | Local removal of link crossings; `planarity.ts` says whether zero was reachable                    |
| `session.ts`                                                 | The `sky_session` cookie helpers                                                                   |
| `link.ts`                                                    | The `__pending_link` cookie name (ambiguous-login token)                                           |
| `guards.ts`                                                  | `requireAdmin(locals)`                                                                             |
| `outbound.ts`                                                | `OUTBOUND_BUDGET_MS`, the single deadline every server-to-server fetch carries                     |

## Tests

`bun run test` (vitest). The `include` pattern in `vitest.config.ts` names **both**
`src/**` and `tests/**`: it used to name only the first, so `tests/api.test.ts`
had never once run. It was not passing and it was not failing - it was invisible,
and its assertions had rotted against the route it claimed to cover (a mock
missing an export the route calls, and an env assignment placed after a hoisted
import, so every case would have answered 500). A test file nobody executes reads
as coverage on every review; if a suite is added outside these two roots, the
pattern is what has to change.

## Deployment topology

Production runs as a single Docker container (`adapter-bun`, Bun runtime) on
port `3001`, behind a reverse proxy that terminates TLS for `sky.emse.fr`. The
`database/` directory is a mounted volume holding `sky.db`, `schema.sql`, and the
generated `positions.json`. See [deployment.md](deployment.md) for the full
picture.

Bun is the production runtime: the driver is `bun:sqlite`, a Bun builtin, so the maintenance
scripts (`init-db.js`, migrations) cannot run under Node at all.
The graph layout is TypeScript in-process, so there is no Python dependency at
runtime.
