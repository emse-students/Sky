/**
 * The sky's overall arrangement, "compact galaxy" (owner, 2026-12-09): each family keeps the shape
 * its own layout gave it, and the families nest by their REAL silhouettes - stars and links - instead
 * of the circles that enclosed them, which left an empty ring around any family with one long arm.
 * Stars with no link are sown in the gaps between families, never far away.
 *
 * Everything happens on a grid of `CELL` map units. A family's footprint is the cells its stars and
 * links cover; placed, it reserves that footprint grown by `MARGIN_CELLS`, so a family is never
 * closer to another than about one link and no link can cross another family's.
 *
 * Deterministic: the order of families, of rotations and of candidate cells is fixed, and the lone
 * stars are spread by a hash of their id, so the same graph always gives the same sky.
 */

import { hashString } from '#lib/utils/format.js';

export interface Point {
  x: number;
  y: number;
}

/** A family already laid out on its own, centred on its centroid. */
export interface Family {
  nodes: Record<string, Point>;
  links: [string, string][];
}

/** Side of one grid cell, in map units (a link is 180). */
export const CELL = 90;
/**
 * Cells kept free around a family: five, 450 units or two and a half links (owner, 2026-12-09,
 * between two tries): at two the sky was one dense cluster, at seven every family stood apart; at
 * five the sky is open and the small families still nest in the big one's hollows.
 */
const MARGIN_CELLS = 5;
/**
 * Cells between a lone star's cell and any family's: two. With the rounding of a star to its cell
 * and the jitter, a lone star sits at least about 130 units (most of a link) from any family's star,
 * so it does not read as linked; smaller than the families' own margin, so it fits in their gaps.
 */
const LONE_CLEARANCE_CELLS = 2;
/** Cells kept free around a lone star, so lone stars do not clump. */
const LONE_MARGIN_CELLS = 1;
/** Rotations tried for each family (multiples of 45 degrees): rigid, so a family keeps its shape. */
const ROTATIONS = 8;

/** A set of grid cells, keyed by `key(i, j)`. */
type Cells = Set<number>;

/** One integer per cell; the grid never reaches 2^15 cells from the origin. */
function key(i: number, j: number): number {
  return (i + 32768) * 65536 + (j + 32768);
}

/** The cells a family covers: its stars, and its links sampled every half cell. */
function footprint(nodes: Record<string, Point>, links: [string, string][]): Cells {
  const cells: Cells = new Set();
  const mark = (p: Point) => cells.add(key(Math.round(p.x / CELL), Math.round(p.y / CELL)));
  for (const p of Object.values(nodes)) mark(p);
  for (const [a, b] of links) {
    const pa = nodes[a];
    const pb = nodes[b];
    if (!pa || !pb) continue;
    const steps = Math.ceil(Math.hypot(pb.x - pa.x, pb.y - pa.y) / (CELL / 2));
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      mark({ x: pa.x + (pb.x - pa.x) * t, y: pa.y + (pb.y - pa.y) * t });
    }
  }
  return cells;
}

/** `cells` grown by `r` cells in every direction (a disc). */
function grow(cells: Cells, r: number): Cells {
  const out: Cells = new Set();
  for (const c of cells) {
    const i = Math.floor(c / 65536) - 32768;
    const j = (c % 65536) - 32768;
    for (let di = -r; di <= r; di++) {
      for (let dj = -r; dj <= r; dj++) {
        if (di * di + dj * dj <= r * r) out.add(key(i + di, j + dj));
      }
    }
  }
  return out;
}

/** `p` turned by `angle` around the origin. */
function rotate(p: Point, angle: number): Point {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
}

/** Grid offsets ordered by distance from the origin (then by angle): the spiral every search walks. */
function spiral(radius: number): [number, number][] {
  const out: [number, number, number, number][] = [];
  for (let i = -radius; i <= radius; i++) {
    for (let j = -radius; j <= radius; j++) {
      const d = i * i + j * j;
      if (d <= radius * radius) out.push([i, j, d, Math.atan2(j, i)]);
    }
  }
  out.sort((a, b) => a[2] - b[2] || a[3] - b[3]);
  return out.map(([i, j]) => [i, j]);
}

/** The cell coordinates of a footprint, for testing many offsets of it quickly. */
function coords(cells: Cells): [number, number][] {
  return [...cells].map((c) => [Math.floor(c / 65536) - 32768, (c % 65536) - 32768]);
}

/**
 * Place every family, biggest first, at the free spot nearest the centre of the sky, trying each
 * rotation there. Returns the final position of every star of every family.
 */
export function packFamilies(families: Family[]): {
  positions: Record<string, Point>;
  /** The cells a lone star may not use: every family's footprint grown by the lone clearance. */
  near: Cells;
} {
  const positions: Record<string, Point> = {};
  const taken: Cells = new Set();
  const near: Cells = new Set();
  const order = families
    .map((f) => ({ f, size: Object.keys(f.nodes).length, first: Object.keys(f.nodes).sort()[0] }))
    // Biggest first; ties by the smallest id, so the order never depends on the input's.
    .sort((a, b) => b.size - a.size || (a.first < b.first ? -1 : 1));

  /** Farthest reserved cell from the centre, in cells. */
  let takenReach = 0;
  let walkRadius = 0;
  let walk = spiral(0);
  for (const { f } of order) {
    const shapes = Array.from({ length: ROTATIONS }, (_, k) => {
      const angle = (k * 2 * Math.PI) / ROTATIONS;
      const nodes: Record<string, Point> = {};
      for (const [id, p] of Object.entries(f.nodes)) nodes[id] = rotate(p, angle);
      return { nodes, cells: coords(footprint(nodes, f.links)) };
    });
    // Any offset farther than this is free: each cell of the family then lies beyond every
    // reserved cell. So the walk always ends on a free spot, whatever the families' shapes - an
    // area bound (the walk's first version) does not hold for sparse, long-armed families.
    let shapeReach = 0;
    for (const { cells } of shapes) {
      for (const [i, j] of cells) shapeReach = Math.max(shapeReach, Math.hypot(i, j));
    }
    const needed = Math.ceil(takenReach + shapeReach) + 1;
    if (needed > walkRadius) {
      // Grown by half again at least, so the walk is rebuilt a few times, not once per family. Its
      // order does not depend on its radius, so a wider walk finds the same nearest spot.
      walkRadius = Math.max(needed, Math.ceil(walkRadius * 1.5));
      walk = spiral(walkRadius);
    }
    let placed = false;
    for (const [di, dj] of walk) {
      for (const shape of shapes) {
        if (shape.cells.some(([i, j]) => taken.has(key(i + di, j + dj)))) continue;
        const moved: Record<string, Point> = {};
        for (const [id, p] of Object.entries(shape.nodes)) {
          moved[id] = { x: p.x + di * CELL, y: p.y + dj * CELL };
          positions[id] = moved[id];
        }
        const cells = footprint(moved, f.links);
        for (const c of grow(cells, MARGIN_CELLS)) {
          taken.add(c);
          takenReach = Math.max(
            takenReach,
            Math.hypot(Math.floor(c / 65536) - 32768, (c % 65536) - 32768)
          );
        }
        for (const c of grow(cells, LONE_CLEARANCE_CELLS)) near.add(c);
        placed = true;
        break;
      }
      if (placed) break;
    }
    if (!placed) {
      // The walk reaches past every reserved cell (see `needed`): reaching here is a defect.
      throw new Error(`packFamilies: no free spot for a family of ${Object.keys(f.nodes).length}`);
    }
  }
  return { positions, near };
}

/**
 * Sow the lone stars in the gaps of the sky: on free cells within the galaxy's radius, each spread
 * by a hash of its id, never next to another lone star. A star that finds no gap inside goes just
 * outside the rim.
 */
export function sowLoneStars(
  ids: string[],
  positions: Record<string, Point>,
  near: Cells
): Record<string, Point> {
  const out: Record<string, Point> = {};
  let rim = 0;
  for (const p of Object.values(positions)) rim = Math.max(rim, Math.hypot(p.x, p.y));
  const rimCells = Math.max(4, Math.ceil(rim / CELL));
  const blocked = new Set(near);
  let free = spiral(rimCells).filter(([i, j]) => !blocked.has(key(i, j)));
  let ring = rimCells;
  for (const id of [...ids].sort()) {
    while (free.every(([i, j]) => blocked.has(key(i, j)))) {
      // Every gap is used: widen the band by a ring of cells.
      ring += 2;
      free = spiral(ring).filter(([i, j]) => i * i + j * j > (ring - 2) * (ring - 2));
    }
    const h = hashString(id);
    const start = h % free.length;
    for (let k = 0; k < free.length; k++) {
      const [i, j] = free[(start + k) % free.length];
      if (blocked.has(key(i, j))) continue;
      // A little jitter inside the cell, so lone stars do not sit on a visible grid.
      const jx = (((h >>> 8) % 100) / 100 - 0.5) * CELL * 0.6;
      const jy = (((h >>> 16) % 100) / 100 - 0.5) * CELL * 0.6;
      out[id] = { x: i * CELL + jx, y: j * CELL + jy };
      for (const c of grow(new Set([key(i, j)]), LONE_MARGIN_CELLS)) blocked.add(c);
      break;
    }
  }
  return out;
}
