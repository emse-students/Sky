# Frontend

The frontend is a Svelte 5 app rendering the star map with three.js (WebGL), with a
few supporting pages (tree editor, account, admin). This page covers the data
flow, rendering, and i18n.

## Stores

Svelte stores in `src/lib/stores/`:

- **`graphStore`** (`graphStore.ts`) - the loaded graph
  (`{ people, relations, positions }`). `graphStore.load()` fetches
  `/api/graph` and `/api/positions` in parallel (cache-busted with a timestamp),
  converts the wire shapes (`source/target` -> `id1/id2`, people object ->
  array), and calls `ensureAllPositioned` so every person has a position.
- **`selectedPersonId`**, **`focusDepth`** (default 3) - drive focus mode.
- **`filteredGraph`** - a derived store: with no selection it is the whole graph;
  with a selection it is the sub-graph within `focusDepth` hops
  (`findNeighborsWithinHops`, BFS over undirected relations). Only the map's spoken summary
  counts it now: the map DIMS what lies outside the neighbourhood instead of hiding it.
- **`cameraStore`** (`cameraStore.ts`) - what the map shows, as a flat `View` (the world point
  at the screen centre, and the scale). The map writes it on every frame it draws; the starfield's
  parallax reads it, and the map starts from it when it mounts, so a view set before three.js is
  up (the landing) is where the map opens.
- **`themeStore`** (`themeStore.ts`) - light/dark theme, persisted; has a test.
- **`dialogStore`** (`dialogStore.ts`) - `confirmDialog()` / `alertDialog()`, the in-app
  replacements of the browser's `confirm()` / `alert()`, drawn once at the root by
  `ConfirmDialog.svelte`. From the keyboard: the focus opens on the button that changes nothing
  ("Cancel" for a confirm), Enter and Space activate the button that holds the focus and nothing
  else, Tab stays among the dialog's buttons, Escape cancels, and the focus returns to what held
  it when the dialog is answered (pinned in `ConfirmDialog.test.ts`).

### Gestures

The map's gestures are three.js's `OrbitControls`, configured per view in `Sky3DCanvas`:

- **Flat** (the map): a drag (left, middle or right button, or one finger) pans in the screen's
  plane, the wheel zooms to the cursor, two fingers pinch-zoom and pan; nothing turns; the arrows
  pan, Z / Shift + Z zoom out / in, F shows the whole sky.
- **Lifted** (3D): the SolidWorks mapping of the section below.
- Zooming out stops at three times the distance showing the whole sky; zooming in at 150 units.

### Never hide a star

`ensureAllPositioned(people, serverPositions)` keeps server positions as-is and
places any person missing from `positions.json` on a deterministic outer ring
(angle + radius from `hashString(id)`). This guarantees the whole roster is
visible even when `positions.json` lags the graph (a node added since the last
recompute, or a recompute that failed server-side). It logs a warning suggesting
a positions recompute. This is the client's own fallback: the server sows lone stars in the gaps
(`sowLoneStars`), which needs the whole layout.

## Rendering

- **`Sky3DCanvas.svelte`** draws the map with three.js: the stars as one `Points` object (a soft
  glow texture, additive blending), the links as two `LineSegments` (official solid, adoption
  dashed). It is the map in both views (owner, 2026-12-09), flat by default: the sky seen from
  straight above with no depth. Rendering is on demand: a frame only while a tween, the damping or
  the slow turn moves something. It is mounted once the graph is loaded and remounted on a reload
  (`{#key $graphStore}` in the page): its scene is built from the graph once.
  - Stars are tinted by promo (a person's `level`, their entry year): darker = older, lighter =
    more recent (`promoColor` in `src/lib/utils/promoColor.ts`, normalised against the min/max
    promo, unknown promos neutral). The selected star has a gold halo.
  - **Focus dims, it does not hide** (owner, 2026-12-09: better than the old map's all-or-nothing):
    outside the selection's neighbourhood (focus depth) stars and links keep 16% of their colour.
  - **Star size**: 160 world units, so stars grow as one zooms in; flat, never under 8 screen px
    (halo 20 px), or a zoomed-out sky is dust. A constant 24 px was tried: at the whole sky's zoom
    stars are a few pixels apart and the glows merged into one haze. The floor fades as the sky
    lifts.
  - **Names** (`placeLabels` in `sky3d.ts`, pure): the selected star, its neighbourhood (40 at
    most, nearest first), the hovered star, and, once a link is 36 px long on screen, up to 15
    stars nearest the camera (flat: nearest the centre), each kept only if it overlaps no name
    already kept. Names are HTML spans over the canvas, 12 px.
  - **Map controls** (`MapControls.svelte`, tested in `MapControls.test.ts`): a right-edge column
    of round translucent 40 px discs, 8 px apart, no border or shadow (after Google Sky Map, whose
    measurements are in [ui-audit.md](ui-audit.md)); on a phone the column ends with the search, the
    one filled (accent) disc, which opens the full-screen search - zoom in, zoom out (x2 per press, `BUTTON_ZOOM_FACTOR`), **"show the whole sky"**
    (`showWholeSky` in `src/lib/stores/mapActions.ts`: leaves focus and fits EVERY star to 85% of
    the area below the top bar), "my star" (when the user has one) and a collapsible legend (promo
    ramp, unknown promo, selected star, solid = parrainage, dashed = adoption), the 2D/3D switch and,
    lifted, the slow turn. Buttons reach the map through `mapActions`, which hands them to the
    driver the map registers (`sky3dDriver`); the camera flies there. "Sortir" and the brand show
    the whole sky the same way; deselecting by itself (a click on empty space) does not move the
    camera.
  - **One framing of a star** (`focusView` in `camera.ts`, `frameStar` in `mapActions.ts`): the
    STAR at the centre of the band the chrome leaves free (`framingInsets`, set by the page: below
    the focus chip and above the peek on a phone, below the chip and right of the 400 px drawer on
    desktop), zoomed so its neighbourhood within the focus depth fits that band with a 1.5 margin,
    capped to [0.1, 1], a lone star at 0.8. Centring the neighbourhood's BOX instead put the star at
    59% of the Mi 9T's height, half under the sheet. The auto-zoom on selection, "my star", the
    sheet's "centre" button and the landing all use it, so they land on the same view.
  - **The landing** (user decision, 2026-09-25; `decideLanding` in `src/lib/utils/landing.ts`,
    unit-tested): once the graph has loaded, a signed-in member whose account has a positioned star
    lands ON it - selected (so its sheet opens at peek with the card, godparents and godchildren)
    and framed INSTANTLY (no flight from the overview: before the map is up, the view is written to
    `cameraStore`, which the map opens on; the selection's auto-zoom then targets the same view). A selection already made wins; no star keeps the
    overview; signed out nothing changes. Decided once per page load, from a `graphStore`
    SUBSCRIPTION: run from a `$:` statement, the selection it wrote never re-ran `syncProfile`
    (a store written inside a reactive statement does not re-run the statements already run in that
    flush), so the star was in focus and no sheet opened. The sheet's link list is derived from the
    STORES (`directLinks($selectedPersonId, $graphStore.relations)`), never from `currentProfile`:
    that variable is assigned inside `syncProfile()`, which the `$:` sort cannot see, so on the
    landing flush the list was computed before the profile existed and read "no links" until the
    next reselection (Mi 9T, #129). The landing (sheet open, star centred, links LISTED) and "my
    star" paths are pinned by mounting the real page in `src/routes/page.test.ts`, with fresh
    modules per test (`vi.resetModules`): a graph left loaded by the previous test lands during
    mount, a different flush, and hid that defect. Selecting goes through `selectStar`
    (`graphStore.ts`): a star already selected asks for its sheet back instead of a silent re-set.
  - **First-visit hint**: "pinch / scroll to zoom, tap / click a star; the whole sky is at the
    bottom right", above any open sheet, until the first pointer down anywhere; remembered in
    `localStorage` (`sky.mapHintSeen`; the 3D view has its own, `sky.map3dHintSeen`), shown again
    if storage is unavailable.
- **`StarfieldCanvas.svelte`** is the animated background.
- Avatars are `<img>` pointing at `/api/avatar/{id}`; on load error the UI falls
  back to initials (`getPersonInitials`). A per-id `imageErrors` flag tracks this.

## The home page (`+page.svelte`)

The map page owns the search box, the loading overlay (a random themed message
from `home_loading_*`), the focus chip and the profile panel.

- **The profile panel** is `ProfileSheet.svelte` (tested in `ProfileSheet.test.ts`): a left
  drawer below the top bar on desktop, and on a phone (<= 768 px) a bottom sheet after the Google
  Maps place sheet. It opens at a **peek** of exactly its content, `SHEET_PEEK_PX` = 176 CSS px
  (196 dp on the Mi 9T): the handle, ONE row (40 px avatar, name over "Promo 2024" as plain muted
  text, round translucent 40 px icon actions - centre the view, Canari profile), the first links
  heading and the first parent line, without scrolling. It snaps to **half** (60%) and **full**
  (88%). Dragging is on the handle only
  (`touch-action: none`), the release projected 180 ms along its velocity and snapped to the
  nearest state, or dismissed below 60% of the peek (`settleSheet` in `src/lib/utils/sheet.ts`,
  unit-tested). The handle is also a button: a tap or Enter toggles peek / full, ArrowUp /
  ArrowDown step. Escape closes the panel on every device; focus moves into it on open (a
  non-modal `role="dialog"` named by the person's name). It reports the pixels it covers
  (`covered`), which the map controls clear. Past half the screen the map controls AND the focus
  chip step aside (`sheetLeavesMapUsable`, one predicate for both): at full the old hub used to show as
  a strip between the top bar and the sheet.
  Dismissing it on a phone keeps the star in focus; tapping that star again reopens it
  (`profileReopenRequests` in `graphStore.ts`, since re-setting the same selected id notifies
  nobody).
- The panel lists the person's **direct links** (godparents and godchildren, from `directLinks` in
  `graphStore.ts`, `id1 -> id2` = parrain -> fillot), each a button that selects that star: the
  accessible way to walk the graph the canvas draws. The canvas itself has a visually-hidden,
  `aria-live` one-sentence summary beside it (how many stars and links, or who is in focus).
- **The focus chip**: one translucent pill, 40 px high and as wide as its content, centred at the
  top (under the bar on desktop, at the very top on a phone): target icon, depth ("3 sauts"), -, +
  and an x that leaves focus (the whole sky). It replaced a 280 px card the user called "enorme".
  Past half the screen of sheet it steps aside with the controls.
- **A phone has no top bar on the map** (Sky Map): the bar is transparent, only the account disc
  (40 px, translucent, top-right) remains; searching brings it back as an opaque search row with a
  back arrow, results full-screen. Desktop keeps the bar.
- **Immersive**: on a phone a tap on EMPTY sky toggles every control over the map (`chromeHidden`
  in `src/lib/stores/mapChrome.ts`); a tap on a star selects and never toggles, and the sheet stays.
  The touch path cancels the compatibility mouse events after a tap, whose synthetic `click` on
  empty space used to DESELECT the focused star.
- **Search on a phone** (the search disc) opens a search row at the top and full-screen results, left-aligned, the short
  placeholder "Rechercher"; Escape or the back arrow close it without closing the sheet.
- **The account menu** is rendered only while open (click, or hover with a mouse; Escape and a
  click outside close it), so a closed menu is absent from the accessibility tree.
- The logo tiles (top bar, landing) are flat: a solid accent, no glow, no gradient. The search
  field keeps its focus ring - that is accessibility, not decoration.
- `app.css` makes form controls inherit the page face (buttons used to render in the system font).

Selecting a star loads its Canari profile
(`GET /api/canari/{id}`, see [integrations.md](integrations.md)) to show bio and
clubs; a "View on Canari" link points at `<canariUrl>/profile/<sub>` (the
`canariUrl` comes from `+layout.server.ts`).

Search uses `personMatchScore` (see
[matching-and-search.md](matching-and-search.md)) for tolerant, inversion-aware
ranking.

## The tree editor (`tree/+page.svelte`)

The page reads `/api/entourage` and writes through `/api/relationships` and `/api/relatives`, and
it says what happened to each:

- **A tree that could not be read is not an absent fiche.** Only a 404 means the person has no
  fiche. Any other status, or no answer, shows "could not be loaded" with a retry; a tree already on
  screen stays, and an alert says its refresh failed.
- **Removing a link asks first**, in the in-app confirm dialog, naming the person. A removal the
  server refused is reported with the reason it gave; one that got no answer, with a message of the
  page's own. The deletion of the star a removal left without any link reports its failure too.

Pinned in `src/routes/tree/page.test.ts`.

## Internationalization

Sky uses **Paraglide** (inlang). Messages are authored in `messages/fr.json` and
`messages/en.json` and compiled to `src/lib/paraglide/` by
`paraglide-js compile` (run as part of `bun run check`). Components import
`{ m } from "$lib/paraglide/messages"` and call `m.key()` or `m.key({ param })`.

- No user-facing string is inline; everything routes through `m.*()`.
- The locale is resolved server-side by the paraglide hook and reflected in
  `<html lang>`, so SSR output and server-thrown messages (API errors,
  `RelationError`) are already in the right language.
- `LocaleSwitcher.svelte` lets the user switch FR/EN.

When adding UI: add the key to both `fr.json` and `en.json`, keep text ASCII
(straight quotes/apostrophes, hyphens; ellipsis `…` allowed), and never leave a
French literal in code. Changing a component that carries a translated string
usually means updating its message keys in the same change.

## The 3D sky (the map's 2D/3D button, 2026-12-08)

The map's 2D/3D button lifts the flat map into space, on phones too: x and y are the layout,
the depth is the promotion (`PROMO_STEP` per year, recent towards the viewer). The prototype page
`/ciel-3d` is gone: its address redirects to the map (`routes/ciel-3d/+server.ts`). Owner's
decisions of 2026-12-08, all on the recommended option: the button lives in the map; flat by
default; names of the selection's neighbourhood and of the nearest stars; recent promotions towards
the viewer; slow turn off by default; back to flat on the selected star; SolidWorks controls. On
2026-12-09 the owner dropped the promotion years written beside the layers, and made the flat view
of this renderer the map itself (the 2D canvas, `GraphCanvas`, is deleted).

- **One component, one motion.** `mapView` (`'2d'` flat, `'3d'` lifted) is the button's store;
  the map reacts to it: lifting, the sky rises AROUND the depth of the selected star (lifting around
  the middle promotion sent a recent star straight past the camera) while the camera tilts;
  flattening, the camera comes back over the selected star's neighbourhood (`starView`), else over
  what it looked at. The switch is a state machine (`ViewSwitch` in `sky3d.ts`, unit-tested): one
  motion at a time, a view asked for during a motion applied when it ends (a fast double tap ends
  on the view the button shows), and during a motion no gesture, key or action moves the camera,
  so the sky is never left half lifted under the other view's controls. A tween's promise says
  whether it ARRIVED: only an arrival hands over to the next view.
- **Controls, after SolidWorks**: middle drag turns, Ctrl + middle drag pans, Shift + middle drag
  zooms, the wheel zooms to the cursor, a middle click on a star makes it the centre of rotation, a
  middle double click or F shows the whole sky, arrows turn by 15 degrees (Shift: 90), Ctrl + arrows
  pan, Z / Shift + Z zoom out / in. Ctrl + F and Ctrl + Z stay the browser's, and keys pressed in
  the person sheet scroll it. A left drag turns too and a right drag pans, because a touchpad
  has no middle button. A click selects (empty sky deselects; a tap on empty sky toggles the
  controls, as flat). Touch: one finger turns, two zoom and pan. The slow turn is a button (in 3D
  only) and stops at the first gesture. First-use hint per view (`sky.map3dHintSeen`).
- The map's layer sits at `z-index: 1`: without it the starfield (`z-index: 0`) took every
  pointer event and only the keyboard reached the sky.
