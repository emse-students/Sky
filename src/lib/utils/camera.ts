/**
 * Pure camera math for the star map, in the flat map's terms: a view is the world point at the
 * screen centre and a scale (screen px per map unit). `fitView` and `focusView` say what to frame;
 * the map (`Sky3DCanvas`) turns a view into its camera (`topDownCamera` in `sky3d.ts`), and its
 * gestures (pan, wheel, pinch) are three.js's OrbitControls.
 */

/** The part of the camera a gesture changes: the world point at the screen centre, and the scale. */
export interface View {
  x: number;
  y: number;
  zoom: number;
}

/** Canvas size in pixels. */
export interface Viewport {
  width: number;
  height: number;
}

/**
 * Closest zoom a framing may ask for: names are drawn at a constant screen size, so past this a
 * framing only spreads stars apart into emptier space.
 */
export const MAX_ZOOM = 5;

/** Zoom factor of one press on the + / - map control: x2, one "zoom level" of Google Maps. */
export const BUTTON_ZOOM_FACTOR = 2;

/** Share of the visible area a fitted graph fills, leaving a margin so no star sits on an edge. */
export const FIT_FILL = 0.85;

/** Zoom used to "fit" a single star, which has no extent to fit (the same as a lone selection). */
export const SINGLE_STAR_ZOOM = 0.8;

/** Screen pixels covered by chrome on an edge (the top bar, a bottom sheet), where nothing fits. */
export interface Insets {
  top: number;
  bottom: number;
  /** Covered on the left (the desktop person drawer); 0 when omitted. */
  left?: number;
}

/**
 * The view that fits every point of `positions` inside the part of the viewport `insets` leaves
 * uncovered, centred in it - the "recentre" control. Returns null when there is nothing to fit.
 */
export function fitView(
  positions: Iterable<{ x: number; y: number }>,
  viewport: Viewport,
  insets: Insets = { top: 0, bottom: 0 }
): View | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pos of positions) {
    minX = Math.min(minX, pos.x);
    maxX = Math.max(maxX, pos.x);
    minY = Math.min(minY, pos.y);
    maxY = Math.max(maxY, pos.y);
  }
  if (minX === Infinity) return null;

  const visibleHeight = Math.max(1, viewport.height - insets.top - insets.bottom);
  const fitX = maxX > minX ? (viewport.width * FIT_FILL) / (maxX - minX) : Infinity;
  const fitY = maxY > minY ? (visibleHeight * FIT_FILL) / (maxY - minY) : Infinity;
  const fit = Math.min(fitX, fitY);
  const zoom = fit === Infinity ? SINGLE_STAR_ZOOM : Math.min(fit, MAX_ZOOM);

  // The camera names the world point at the SCREEN centre; the graph's centre must land on the
  // centre of the uncovered area instead, which sits (top - bottom) / 2 below it.
  const shift = (insets.top - insets.bottom) / 2;
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2 - shift / zoom, zoom };
}

/** Zoom for a star whose neighbourhood has no extent (alone, or no positioned neighbour). */
export const LONE_STAR_ZOOM = 0.8;

/** Breathing room around a framed neighbourhood: its box fills 1 / FOCUS_MARGIN of the screen. */
export const FOCUS_MARGIN = 1.5;

/**
 * Zoom range of a neighbourhood framing: never closer than 1 (a small family is not blown up into
 * empty space), never further than 0.1 (a huge one still reads as a neighbourhood, not the sky).
 */
export const FOCUS_ZOOM_MIN = 0.1;
export const FOCUS_ZOOM_MAX = 1;

/**
 * The view that frames a star's neighbourhood: the STAR at the centre of the band the chrome leaves
 * free (`insets`: the focus chip above, the peek sheet below, the desktop drawer on the left), zoomed
 * so every star of `group` (the stars within the focus depth) is inside that band with a margin,
 * the zoom capped to the focus range. A star with no neighbour at a distance gets `LONE_STAR_ZOOM`.
 *
 * Centring the star, not the neighbourhood's box, is the point: the box's centre put the selected
 * star at 59% of the screen height on the Mi 9T, half hidden by the sheet, with the upper half of
 * the screen empty sky. The ONE framing of a selection - the auto-zoom, "go to my star", "centre the
 * view" and the landing all use it, so they land on the same view.
 */
export function focusView(
  star: { x: number; y: number },
  group: readonly { x: number; y: number }[],
  viewport: Viewport,
  insets: Insets = { top: 0, bottom: 0 }
): View {
  const left = insets.left ?? 0;
  const bandW = Math.max(1, viewport.width - left);
  const bandH = Math.max(1, viewport.height - insets.top - insets.bottom);

  // Half-extent of the neighbourhood around the STAR, on each axis.
  let halfW = 0;
  let halfH = 0;
  for (const p of group) {
    halfW = Math.max(halfW, Math.abs(p.x - star.x));
    halfH = Math.max(halfH, Math.abs(p.y - star.y));
  }
  const zoom =
    halfW === 0 && halfH === 0
      ? LONE_STAR_ZOOM
      : Math.min(
          Math.max(
            Math.min(bandW / (2 * halfW * FOCUS_MARGIN), bandH / (2 * halfH * FOCUS_MARGIN)),
            FOCUS_ZOOM_MIN
          ),
          FOCUS_ZOOM_MAX
        );

  // The camera names the world point at the SCREEN centre; the star must sit at the BAND centre.
  const bandCx = left + bandW / 2;
  const bandCy = insets.top + bandH / 2;
  return {
    x: star.x - (bandCx - viewport.width / 2) / zoom,
    y: star.y - (bandCy - viewport.height / 2) / zoom,
    zoom,
  };
}
