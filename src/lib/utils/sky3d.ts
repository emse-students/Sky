/**
 * The 3D sky's geometry, pure: where each star sits, and how a 2D map view and a 3D camera
 * correspond, so switching between the two views is one continuous motion.
 *
 * The map's 2D layout (`positions.json`) gives x and y, so a family keeps the shape people know.
 * The promotion gives the depth: one step per year, recent promotions towards the viewer and older
 * ones away (owner, 2026-12-08), so every godparent link climbs one generation and a family is a
 * volume. A star with no known promotion sits on the middle plane, nudged by a hash of its id so lone
 * stars do not share one sheet. Deterministic: the same graph always gives the same sky.
 *
 * Axes: x is the map's x; y is the map's y FLIPPED (a canvas grows downward, a 3D scene upward);
 * z points at a viewer looking down on the map, so the map seen from +z is the 2D map itself.
 */

import type { Person, Position } from '#lib/types/graph.js';
import type { View, Viewport } from '#lib/utils/camera.js';
import { hashString } from '#lib/utils/format.js';

/**
 * Depth between two consecutive promotions, in map units (a 2D link is ~180): deep enough that the
 * ~30 promotions span about as much as the map is wide, so the sky is a volume, not a slab.
 */
export const PROMO_STEP = 600;
/** Spread, in map units, of the stars with no promotion around the middle plane. */
const UNKNOWN_SPREAD = 600;
/** Vertical field of view of the 3D camera, in degrees. */
export const FOV_DEGREES = 50;

export interface Star3D {
  id: string;
  x: number;
  y: number;
  /** Depth at full lift; the view scales it from 0 (the flat 2D map) to 1. */
  z: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** The median of the known promotions, the middle plane of the sky (0 when none is known). */
export function middlePromo(people: Person[]): number {
  const levels = people
    .map((p) => p.level)
    .filter((l): l is number => typeof l === 'number')
    .sort((a, b) => a - b);
  if (levels.length === 0) {
    return 0;
  }
  return levels[Math.floor(levels.length / 2)];
}

/** Depth of a promotion at full lift (recent ones towards the viewer). */
export function promoDepth(level: number, middle: number): number {
  return (level - middle) * PROMO_STEP;
}

/**
 * 3D coordinates for every person that has a 2D position; people without one are skipped (the
 * graph store already scatters every missing star, so in practice nobody is).
 */
export function starPositions3D(people: Person[], positions: Record<string, Position>): Star3D[] {
  const middle = middlePromo(people);
  const stars: Star3D[] = [];
  for (const p of people) {
    const at = positions[p.id];
    if (!at) {
      continue;
    }
    const z =
      typeof p.level === 'number'
        ? promoDepth(p.level, middle)
        : ((hashString(p.id) % 1000) / 1000 - 0.5) * UNKNOWN_SPREAD;
    stars.push({ id: p.id, x: at.x, y: -at.y, z });
  }
  return stars;
}

/** Distance from which a camera with `FOV_DEGREES` sees `height` world units across its height. */
function distanceFor(height: number): number {
  return height / 2 / Math.tan((FOV_DEGREES * Math.PI) / 360);
}

/**
 * The 3D camera that shows exactly what the 2D `view` shows: straight above the view's centre, at
 * the distance where the z = 0 plane appears at the view's zoom. Stars at depth 0 then land on the
 * same pixels in both views.
 */
export function topDownCamera(view: View, viewport: Viewport): { target: Vec3; eye: Vec3 } {
  const target = { x: view.x, y: -view.y, z: 0 };
  const d = distanceFor(viewport.height / view.zoom);
  return { target, eye: { x: target.x, y: target.y, z: d } };
}

/** The 2D view a top-down 3D camera at `distance` above `target` shows (inverse of the above). */
export function viewFromTopDown(target: Vec3, distance: number, viewport: Viewport): View {
  const height = 2 * distance * Math.tan((FOV_DEGREES * Math.PI) / 360);
  return { x: target.x, y: -target.y, zoom: viewport.height / height };
}

/** Ease-in-out on [0, 1]: the lift and the landing start and end softly. */
export function easeInOut(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return c < 0.5 ? 4 * c * c * c : 1 - Math.pow(-2 * c + 2, 3) / 2;
}

/** The indices, in the 3D view's star order, of the given person ids (unknown ids are skipped). */
export function indicesOf(ids: Iterable<string>, index: ReadonlyMap<string, number>): Set<number> {
  const out = new Set<number>();
  for (const id of ids) {
    const i = index.get(id);
    if (i !== undefined) out.add(i);
  }
  return out;
}

/** Why a name is on screen, most important first. */
export type LabelKind = 'selected' | 'hover' | 'family' | 'near';

/** A name asked for at a screen point (under its star). */
export interface LabelCandidate {
  key: number;
  text: string;
  x: number;
  y: number;
  kind: LabelKind;
}

/** Approximate box of a 12 px name drawn centred under its star. */
function labelBox(c: LabelCandidate): { x0: number; x1: number; y0: number; y1: number } {
  const w = c.text.length * 7 + 8;
  return { x0: c.x - w / 2, x1: c.x + w / 2, y0: c.y + 8, y1: c.y + 26 };
}

/**
 * The names to draw, in the order given (most important first): each is kept unless its box would
 * overlap one already kept, a star is named once, and at most `maxNear` 'near' names are kept, so
 * the sky stays readable however many stars crowd the view.
 */
export function placeLabels(candidates: LabelCandidate[], maxNear: number): LabelCandidate[] {
  const kept: LabelCandidate[] = [];
  const boxes: ReturnType<typeof labelBox>[] = [];
  const named = new Set<number>();
  let near = 0;
  for (const c of candidates) {
    if (named.has(c.key) || !c.text || (c.kind === 'near' && near >= maxNear)) continue;
    const box = labelBox(c);
    if (boxes.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1)) {
      continue;
    }
    named.add(c.key);
    boxes.push(box);
    if (c.kind === 'near') near++;
    kept.push(c);
  }
  return kept;
}

/** The map's two views: flat (`'2d'`) and lifted into space (`'3d'`). */
export type SkyView = '2d' | '3d';
/** The motion that takes the map from one view to the other. */
export type SkyMotion = 'rise' | 'settle';

/**
 * The switch between the views, as a state machine: one motion at a time, and a view asked for
 * during a motion is applied when it ends - so a fast double tap on the 2D/3D button ends on the
 * view the button shows, never on the other one, and never half lifted. The map runs the motion
 * `want` or `arrived` returns, and calls `arrived` only when that motion REACHED its end (an
 * interrupted motion, at unmount, never arrives).
 */
export class ViewSwitch {
  private current: SkyView;
  private wanted: SkyView;
  private running: SkyMotion | null = null;

  constructor(initial: SkyView) {
    this.current = initial;
    this.wanted = initial;
  }

  /** The view the map is in (during a motion: the one it left). */
  get view(): SkyView {
    return this.current;
  }

  /** True while a motion runs: nothing else may move the camera. */
  get busy(): boolean {
    return this.running !== null;
  }

  /** Ask for `view`. Returns the motion to start now, or null (already there, or one runs). */
  want(view: SkyView): SkyMotion | null {
    this.wanted = view;
    return this.next();
  }

  /** The running motion reached its end. Returns the next motion to start, or null. */
  arrived(): SkyMotion | null {
    if (this.running) this.current = this.running === 'rise' ? '3d' : '2d';
    this.running = null;
    return this.next();
  }

  private next(): SkyMotion | null {
    if (this.running || this.wanted === this.current) return null;
    this.running = this.wanted === '3d' ? 'rise' : 'settle';
    return this.running;
  }
}
