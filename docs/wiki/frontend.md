# Frontend

The frontend is a Svelte 5 app rendering the star map on an HTML canvas, with a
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
  (`findNeighborsWithinHops`, BFS over undirected relations).
- **`cameraStore`** (`cameraStore.ts`) - pan/zoom with smooth interpolation
  toward a target (`targetX/targetY/targetZoom`), plus `calculateMaxPan`.
  Programmatic moves (`setTarget`, e.g. the auto-zoom on selection) ease toward
  the target; zoom GESTURES call `jumpTo`, which sets current and target at once
  (direct manipulation - an easing view cannot keep the anchor under the fingers).
  The canvas repaints on every camera notification (#121), so `updateSmooth` writes nothing once
  settled: a store notifies on every `set` of an object, and a no-op write per frame meant a
  60 fps redraw of an idle map (pinned in `cameraStore.test.ts`).
- **`dialogStore`** (`dialogStore.ts`) - `confirmDialog()` / `alertDialog()`, the in-app
  replacements of the browser's `confirm()` / `alert()`, drawn once at the root by
  `ConfirmDialog.svelte`. From the keyboard: the focus opens on the button that changes nothing
  ("Cancel" for a confirm), Enter and Space activate the button that holds the focus and nothing
  else, Tab stays among the dialog's buttons, Escape cancels, and the focus returns to what held
  it when the dialog is answered (pinned in `ConfirmDialog.test.ts`).

### Zoom gestures

Wheel, trackpad pinch (a wheel event with `ctrlKey`) and two-finger pinch all go
through ONE pure function, `zoomAt` in `src/lib/utils/camera.ts` (unit-tested in
`camera.test.ts`), the contract of Google Maps / Figma / d3-zoom:

- **Multiplicative.** A pinch step scales by `distance / lastDistance`, a wheel
  event by `wheelZoomFactor` - d3-zoom's constants: `2^(-deltaY * 0.002)` in
  pixels (one 100 px notch = x1.15), `0.05` per line (Firefox), and x10 with
  `ctrlKey` so a trackpad pinch tracks the fingers. A 2x spread is 2x at every
  level. (Until 2026-09 the step was ADDITIVE: a 2x spread measured ~x20 on a
  Mi 9T when zoomed out, x1.3 when zoomed in.)
- **Anchored.** The world point under the cursor / pinch midpoint stays under
  it; during a pinch it also follows the midpoint, so one call is scale + pan.
- **Bounded by the graph.** `zoomBoundsFor` sets the minimum at
  `MIN_ZOOM_FIT_RATIO` (0.5) of the zoom at which every positioned star fits
  the viewport, the maximum at `MAX_ZOOM` (5; nodes and labels are drawn at a
  constant screen size, so closer only means emptier). A view a programmatic
  move left outside the range is never pushed further out and never snapped.
- **`themeStore`** (`themeStore.ts`) - light/dark theme, persisted; has a test.

### Never hide a star

`ensureAllPositioned(people, serverPositions)` keeps server positions as-is and
places any person missing from `positions.json` on a deterministic outer ring
(angle + radius from `hashString(id)`). This guarantees the whole roster is
visible even when `positions.json` lags the graph (a node added since the last
recompute, or a recompute that failed server-side). It logs a warning suggesting
a positions recompute. This is the client's own fallback: the server sows lone stars in the gaps
(`sowLoneStars`), which needs the whole layout.

## Rendering

- **`GraphCanvas.svelte`** draws the graph on a 2D canvas: clears, applies the
  camera transform, groups relations, and skips off-screen nodes (viewport
  culling) before drawing stars and labels. It renders `filteredGraph`, so focus
  mode naturally narrows what is drawn.
  - Nodes are tinted by promo (a person's `level`, their entry year): darker =
    older, lighter = more recent. The scale (`promoColor` in
    `src/lib/utils/promoColor.ts`) is normalised against the min/max promo of the
    currently displayed nodes, so the full ramp is used whatever the span;
    unknown promos get a neutral tint. Selected (amber) and hovered (light blue)
    nodes keep their highlight color.
  - **Labels are placed, not all drawn** (`src/lib/utils/labels.ts`, unit-tested in
    `labels.test.ts`), the way a map does it. Every on-screen star is a candidate with a
    screen-space box (names are drawn at a constant 12 px, so collisions are a screen question
    whatever the zoom) and a rank from `labelPriority`: selected > hovered > direct neighbour of
    the selected star > the rest, and within a tier the higher link DEGREE on the whole graph (a
    hub names its family). `placeLabels` walks the candidates in rank order (ties by id, so a
    scene always yields the same labels) and keeps one only if its box, padded by 3 px, overlaps
    none already kept - an occupancy grid of 64 px cells keeps it near-linear. Labels fade in and
    out over ~150 ms (`LabelFader`) instead of popping; while a fade is in flight the on-demand
    loop keeps drawing. There is no zoom threshold any more: at overview only the hubs are named.
    A dark 3 px outline (`strokeText`) keeps a name legible over links - a map halo, functional.
    Only a label actually drawn is a hit target. Until 2026-09 every name was drawn once the zoom
    passed 0.15, piling up into unreadable text in dense families.
  - **Map controls** (`MapControls.svelte`, tested in `MapControls.test.ts`): a right-edge column
    of round translucent 40 px discs, 8 px apart, no border or shadow (after Google Sky Map, whose
    measurements are in [ui-audit.md](ui-audit.md)); on a phone the column ends with the search, the
    one filled (accent) disc, which opens the full-screen search - zoom in, zoom out (x2 per press, `BUTTON_ZOOM_FACTOR`), **"show the whole sky"**
    (`showWholeSky` in `src/lib/stores/mapActions.ts`: leaves focus and fits EVERY star to 85% of
    the area below the top bar), "my star" (when the user has one) and a collapsible legend (promo
    ramp, unknown promo, selected star, solid = parrainage, dashed = adoption). Buttons are not
    gestures: they call `setTarget` and EASE, and each press starts from the camera TARGET so
    quick presses compound. "Sortir" and the brand show the whole sky the same way; deselecting
    by itself (a click on empty space) no longer moves the camera.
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
    and framed INSTANTLY (`jumpTo`, no flight from the overview; the selection's auto-zoom then
    targets the same view and eases nowhere). A selection already made wins; no star keeps the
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
  - **Stars** are a constant 4 CSS px radius at every zoom (`STAR_RADIUS`). Measured on the rig's
    layout at 393 px: at overview the median nearest-neighbour gap is 3.5 px (p25 2.5, p75 6.5),
    so a bigger dot only merges more of the overview. The "dust" seen on the Mi 9T came from the
    canvas being drawn at 1x and upscaled 2.75x: the backing store is now `devicePixelRatio`
    times the CSS size (capped at 3), all geometry staying in CSS px.
  - **First-visit hint**: "pinch / scroll to zoom, tap / click a star; the whole sky is at the
    bottom right", above any open sheet, until the first pointer down anywhere; remembered in
    `localStorage` (`sky.mapHintSeen`), shown again if storage is unavailable.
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

The map has two views of the same sky. The 2D map opens; the 3D sky is a button in `MapControls`
(under "whole sky"), on phones too. The prototype page `/ciel-3d` is gone: its address redirects
to the map (`routes/ciel-3d/+server.ts`). Owner's decisions of 2026-12-08, all taken on the
recommended option: the button lives in the map; 2D by default; names of the selection's
neighbourhood and of the nearest stars; recent promotions
towards the viewer; slow turn off by default; back to 2D on the selected star; SolidWorks controls.

- **One set of stores.** `Sky3DCanvas.svelte` replaces `GraphCanvas` while `mapView` is `'3d'`;
  the search, the person sheet, the focus chip, the buttons and the selection are the map's own.
  `mapActions` (`frameStar`, `showWholeSky`, `zoomBy`) send each move to the view on screen: the 2D
  camera, or the driver the 3D view registers (`sky3dDriver`) while it is mounted.
- **One motion.** `sky3d.ts` maps a 2D view to the top-down 3D camera that shows exactly it
  (`topDownCamera`, inverse `viewFromTopDown`). Opening, the 3D camera starts there and the sky
  lifts while the camera tilts; leaving (`toggleMapView`), the sky flattens onto the 2D view the map
  then lands on (the selected star's neighbourhood, else the view before the switch). Nothing may
  move the camera during the landing (gestures, keys and the map's actions wait): an interrupted
  landing would hand the map a camera still in flight, and the view would jump. The sky lifts
  AROUND the depth of the selected star: lifting around the middle promotion sent a recent star
  straight past the camera.
- **Depth is the promotion** (`PROMO_STEP` per year, recent towards the viewer). Colours are the 2D
  legend's: promotion ramp for stars, gold halo for the selection, official links solid, adoptions
  dashed. Outside the selection's neighbourhood (focus depth) stars and links dim.
- **Names** (`placeLabels`, pure): the selected star, its neighbourhood (40 at most, nearest
  first), the hovered star, and up to 15 stars nearest the camera, each kept only if it overlaps no
  name already kept. No promotion year is written (owner, 2026-12-09: the depth and the colours
  say it).
- **Controls, after SolidWorks**: middle drag turns, Ctrl + middle drag pans, Shift + middle drag
  zooms, the wheel zooms to the cursor, a middle click on a star makes it the centre of rotation, a
  middle double click or F shows the whole sky, arrows turn by 15 degrees (Shift: 90), Ctrl + arrows
  pan, Z / Shift + Z zoom out / in. Ctrl + F and Ctrl + Z stay the browser's, and keys pressed in
  the person sheet scroll it. A left drag turns too and a right drag pans, because a touchpad
  has no middle button. A click selects (empty sky deselects; a tap on empty sky toggles the
  controls, as in 2D). Touch: one finger turns, two zoom and pan. The slow turn is a button (in 3D
  only) and stops at the first gesture. First-use hint per view (`sky.map3dHintSeen`).
- **Rendering on demand**, like the 2D map: frames only while a tween, the damping or the slow turn
  moves something. three.js is imported by `Sky3DCanvas` only, when the 3D view first opens.
- The 3D layer sits at `z-index: 1`, the 2D canvas's level: without it the starfield (`z-index: 0`)
  took every pointer event and only the keyboard reached the sky.
