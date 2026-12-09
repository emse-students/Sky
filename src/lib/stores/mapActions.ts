/**
 * The camera moves the map UI asks for by name - frame a star's neighbourhood, show the whole sky,
 * zoom - so the auto-zoom, "go to my star", the landing on one's own star, the fit button, the
 * zoom buttons and "Sortir" each reach the same view through one implementation instead of their
 * own numbers.
 *
 * One component draws the map (`Sky3DCanvas`, owner 2026-12-09), flat by default and lifted into
 * 3D by a button (owner, 2026-12-08). Each action goes to the driver it registers (`sky3dDriver`);
 * before it is up (three.js loads after the graph), the view is written to `cameraStore`, which the
 * map starts from. The callers never know which.
 */
import { get, writable } from 'svelte/store';
import { cameraStore } from './cameraStore';
import { findNeighborsWithinHops, focusDepth, graphStore, selectedPersonId } from './graphStore';
import { fitView, focusView, type Insets, type View, type Viewport } from '#lib/utils/camera.js';
import { framingInsets } from './mapChrome';

/** Which view the map shows: flat opens; the 3D sky is on demand (owner, 2026-12-08). */
export type MapView = '2d' | '3d';
export const mapView = writable<MapView>('2d');

/** What the map answers while it is mounted. */
export interface Sky3DDriver {
  /**
   * Frame a star's neighbourhood: flat, over `view` (`starView`), lifted, in space; `instant` puts
   * the camera there on this frame. False when the star is not in the sky.
   */
  frameStar(personId: string, view: View | null, instant: boolean): boolean;
  /** Show every star: flat, over `view` (`wholeSkyView`); lifted, from an angle. */
  showWholeSky(view: View | null): void;
  zoomBy(factor: number): void;
}
export const sky3dDriver = writable<Sky3DDriver | null>(null);

/**
 * The 3D camera's slow turn around what it looks at: off until asked (owner, 2026-12-08: nothing
 * moves by itself, a still sky keeps the device idle), and stopped by the first gesture.
 */
export const autoRotate = writable(false);

/** Pixels of the desktop top bar: nothing is framed under it. */
export const TOP_BAR_HEIGHT = 72;

/** A phone has no top bar, only the 40 px account disc 8 px from the top: frame below it. */
export const PHONE_TOP_INSET = 56;

/** Bottom of the focus chip (40 px, 8 px from the top) on a phone: a framed star sits below it. */
export const PHONE_CHIP_BOTTOM = 48;

/** Bottom of the focus chip on desktop: 12 px under the bar, 40 px high. */
export const DESKTOP_CHIP_BOTTOM = TOP_BAR_HEIGHT + 12 + 40;

/** Width of the desktop person drawer (ProfileSheet): a framed star sits right of it. */
export const DRAWER_WIDTH = 400;

/** The canvas is the full window. */
function viewport(): Viewport {
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * The 2D view framing `personId` and the stars within the focus depth (`focusView`), or null when
 * the star has no position.
 */
export function starView(personId: string): View | null {
  const graph = get(graphStore);
  const star = graph.positions[personId];
  if (!star) {
    return null;
  }
  const group = [...findNeighborsWithinHops(personId, graph.relations, get(focusDepth))]
    .map((id) => graph.positions[id])
    .filter((pos) => pos !== undefined);
  return focusView(star, group, viewport(), get(framingInsets));
}

/**
 * Frame `personId` and its neighbourhood. In 2D, `instant` puts the camera there on this frame -
 * the landing, which must not be seen flying in from the overview; otherwise it eases, as every
 * programmatic move does. In 3D the camera flies there. Returns false when the star has no position.
 */
export function frameStar(personId: string, instant = false): boolean {
  const view = starView(personId);
  const driver = get(sky3dDriver);
  if (driver) {
    const framed = driver.frameStar(personId, view, instant);
    console.debug('[mapActions] frame', personId, framed ? '' : '(not in the sky)');
    return framed;
  }
  if (!view) {
    console.debug('[mapActions] frameStar: no position for', personId);
    return false;
  }
  // The map is not up yet: it starts from this view.
  console.debug('[mapActions] frame before the map is up', personId, view);
  cameraStore.jumpTo(view);
  return true;
}

/** The flat view showing every star, clear of the top bar (`insets`). Null when nothing is placed. */
export function wholeSkyView(insets: Insets = { top: TOP_BAR_HEIGHT, bottom: 0 }): View | null {
  return fitView(Object.values(get(graphStore).positions), viewport(), insets);
}

/**
 * Leave focus and show every star: the fit button and "Sortir". Deselecting closes the sheet, so
 * only the top bar is an inset.
 */
export function showWholeSky(insets: Insets = { top: TOP_BAR_HEIGHT, bottom: 0 }): void {
  selectedPersonId.set(null);
  const view = wholeSkyView(insets);
  const driver = get(sky3dDriver);
  if (driver) {
    driver.showWholeSky(view);
    return;
  }
  if (!view) {
    console.debug('[mapActions] showWholeSky: nothing positioned yet');
    return;
  }
  console.debug('[mapActions] whole sky before the map is up, zoom', view.zoom.toFixed(4));
  cameraStore.jumpTo(view);
}

/** Zoom by `factor` about the screen centre (the zoom buttons). Nothing to zoom before the map is up. */
export function zoomBy(factor: number): void {
  const driver = get(sky3dDriver);
  if (!driver) {
    console.debug('[mapActions] zoomBy before the map is up: ignored');
    return;
  }
  driver.zoomBy(factor);
}

/**
 * Switch between the flat map and the 3D sky. The map lifts the sky out of the flat view, and
 * flattens it back over the selected star's neighbourhood or what it looked at (owner, 2026-12-08).
 */
export function toggleMapView(): void {
  const next = get(mapView) === '2d' ? '3d' : '2d';
  console.debug('[mapActions] to', next);
  mapView.set(next);
}
