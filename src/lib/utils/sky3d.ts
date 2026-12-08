/**
 * Where each star sits in the 3D sky prototype (`/ciel-3d`).
 *
 * The map's 2D layout (`positions.json`) gives x and y, so a family keeps the shape people know.
 * The promotion gives the depth: one step per year, so every godparent link climbs one generation
 * and a family becomes a structure you can fly around instead of a flat drawing. A star with no
 * known promotion sits on the middle plane, nudged by a hash of its id so lone stars do not all
 * share one sheet. Pure and deterministic: the same graph always gives the same sky.
 */

import type { Person, Position } from '#lib/types/graph.js';
import { hashString } from '#lib/utils/format.js';

/** Depth between two consecutive promotions, in map units (a 2D link is ~180): deep enough that
 * the ~30 promotions span about as much as the map is wide, so the sky is a volume, not a slab. */
export const PROMO_STEP = 600;
/** Spread, in map units, of the stars with no promotion around the middle plane. */
const UNKNOWN_SPREAD = 600;

export interface Star3D {
  id: string;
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

/**
 * 3D coordinates for every person that has a 2D position; people without one are skipped (the
 * graph store already scatters every missing star, so in practice nobody is).
 * The y axis is flipped: canvas y grows downward, a 3D scene's y grows upward.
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
        ? (middle - p.level) * PROMO_STEP
        : ((hashString(p.id) % 1000) / 1000 - 0.5) * UNKNOWN_SPREAD;
    stars.push({ id: p.id, x: at.x, y: -at.y, z });
  }
  return stars;
}
