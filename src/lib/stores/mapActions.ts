/**
 * The camera moves the map UI asks for by name - frame a star's neighbourhood, show the whole sky,
 * zoom - so the auto-zoom, "go to my star", the landing on one's own star, the fit button, the
 * zoom buttons and "Sortir" each reach the same view through one implementation instead of their
 * own numbers.
 *
 * The map has two views (owner, 2026-12-08): the 2D map, and the 3D sky reached by a button. Each
 * action goes to the view on screen: the 2D camera (`cameraStore`) or, while the 3D view is
 * mounted, the driver it registers (`sky3dDriver`). The callers never know which.
 */
import { get, writable } from 'svelte/store';
import { cameraStore } from './cameraStore';
import { findNeighborsWithinHops, focusDepth, graphStore, selectedPersonId } from './graphStore';
import {
  fitView,
  focusView,
  zoomAt,
  zoomBoundsFor,
  type Insets,
  type View,
  type Viewport,
} from '#lib/utils/camera.js';
import { framingInsets } from './mapChrome';

/** Which view the map shows. The 2D map opens; the 3D sky is on demand (owner, 2026-12-08). */
export type MapView = '2d' | '3d';
export const mapView = writable<MapView>('2d');

/** What the 3D view answers while it is mounted: the same moves, in space. */
export interface Sky3DDriver {
  /** False when the star is not in the 3D sky. */
  frameStar(personId: string): boolean;
  showWholeSky(): void;
  zoomBy(factor: number): void;
  /**
   * Flatten the sky back onto the 2D `view`; resolves once the 3D camera shows exactly it (no other
   * move can interrupt it, and a second call returns the landing already under way).
   */
  land(view: View): Promise<void>;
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
  const driver = get(sky3dDriver);
  if (driver) {
    const framed = driver.frameStar(personId);
    console.debug('[mapActions] frame in 3D', personId, framed ? '' : '(not in the sky)');
    return framed;
  }
  const view = starView(personId);
  if (!view) {
    console.debug('[mapActions] frameStar: no position for', personId);
    return false;
  }
  console.debug('[mapActions] frame', personId, instant ? 'instantly' : 'eased', view);
  if (instant) cameraStore.jumpTo(view);
  else cameraStore.setTarget(view.x, view.y, view.zoom);
  return true;
}

/**
 * Leave focus and show every star: the fit button and "Sortir". Deselecting closes the sheet, so
 * only the top bar is an inset.
 */
export function showWholeSky(insets: Insets = { top: TOP_BAR_HEIGHT, bottom: 0 }): void {
  selectedPersonId.set(null);
  const driver = get(sky3dDriver);
  if (driver) {
    driver.showWholeSky();
    return;
  }
  const view = fitView(Object.values(get(graphStore).positions), viewport(), insets);
  if (!view) {
    console.debug('[mapActions] showWholeSky: nothing positioned yet');
    return;
  }
  console.debug('[mapActions] whole sky at zoom', view.zoom.toFixed(4));
  cameraStore.setTarget(view.x, view.y, view.zoom);
}

/**
 * Zoom by `factor` about the screen centre (the zoom buttons). Each 2D press starts from the
 * camera's TARGET, so three quick presses compound to x8 instead of restarting from the frame in
 * flight.
 */
export function zoomBy(factor: number): void {
  const driver = get(sky3dDriver);
  if (driver) {
    driver.zoomBy(factor);
    return;
  }
  const cam = get(cameraStore);
  const vp = viewport();
  const target = zoomAt(
    { x: cam.targetX, y: cam.targetY, zoom: cam.targetZoom },
    factor,
    { x: vp.width / 2, y: vp.height / 2 },
    vp,
    zoomBoundsFor(get(graphStore).positions, vp)
  );
  console.debug('[mapActions] zoom x', factor, '->', target.zoom.toFixed(3));
  cameraStore.setTarget(target.x, target.y, target.zoom);
}

/**
 * Switch between the 2D map and the 3D sky. To 3D: the 3D view mounts and lifts the sky out of the
 * 2D camera's current view. To 2D (owner, 2026-12-08): the map lands on the selected star's
 * neighbourhood, or on the view it showed before the switch; the 3D view first flattens onto
 * exactly that view, so nothing jumps.
 */
export async function toggleMapView(): Promise<void> {
  if (get(mapView) === '2d') {
    console.debug('[mapActions] to 3D');
    mapView.set('3d');
    return;
  }
  const selected = get(selectedPersonId);
  const cam = get(cameraStore);
  const view = (selected && starView(selected)) || {
    x: cam.targetX,
    y: cam.targetY,
    zoom: cam.targetZoom,
  };
  const driver = get(sky3dDriver);
  console.debug('[mapActions] to 2D, landing on', selected ?? 'the previous view', view);
  if (driver) {
    await driver.land(view);
  }
  cameraStore.jumpTo(view);
  mapView.set('2d');
}
