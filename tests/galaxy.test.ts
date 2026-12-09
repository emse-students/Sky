import { describe, it, expect } from 'vitest';
import {
  CELL,
  packFamilies,
  sowLoneStars,
  type Family,
  type Point,
} from '../src/lib/server/galaxy';

/** A chain of `n` stars, 180 apart, named `${prefix}0..n-1`, centred on the origin. */
function chain(prefix: string, n: number): Family {
  const nodes: Record<string, Point> = {};
  const links: [string, string][] = [];
  for (let i = 0; i < n; i++) {
    nodes[`${prefix}${i}`] = { x: (i - (n - 1) / 2) * 180, y: 0 };
    if (i > 0) links.push([`${prefix}${i - 1}`, `${prefix}${i}`]);
  }
  return { nodes, links };
}

/** Shortest distance between a star of one family and a star of another. */
function closest(a: string[], b: string[], pos: Record<string, Point>): number {
  let best = Infinity;
  for (const x of a) {
    for (const y of b) best = Math.min(best, Math.hypot(pos[x].x - pos[y].x, pos[x].y - pos[y].y));
  }
  return best;
}

describe('packFamilies', () => {
  const families = [chain('a', 12), chain('b', 5), chain('c', 5), chain('d', 2), chain('e', 8)];

  it('places every star, keeps each family rigid, and keeps families apart', () => {
    const { positions } = packFamilies(families);
    for (const f of families) {
      const ids = Object.keys(f.nodes);
      for (const id of ids) expect(positions[id]).toBeDefined();
      // Rigid: every link keeps its length.
      for (const [x, y] of f.links) {
        const d = Math.hypot(positions[x].x - positions[y].x, positions[x].y - positions[y].y);
        expect(d).toBeCloseTo(180, 6);
      }
    }
    const ids = families.map((f) => Object.keys(f.nodes));
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        // The families' margin, less the rounding of a star to its cell.
        expect(closest(ids[i], ids[j], positions)).toBeGreaterThan(4 * CELL);
      }
    }
  });

  it('puts the biggest family at the centre, and replays identically', () => {
    const first = packFamilies(families).positions;
    const big = Object.keys(families[0].nodes).map((id) => first[id]);
    const cx = big.reduce((s, p) => s + p.x, 0) / big.length;
    const cy = big.reduce((s, p) => s + p.y, 0) / big.length;
    expect(Math.hypot(cx, cy)).toBeLessThan(CELL);
    expect(packFamilies([...families].reverse()).positions).toEqual(first);
  });
});

/** A star of `arms` straight arms of `length` stars each, named `${prefix}...`: wide and sparse. */
function spider(prefix: string, arms: number, length: number): Family {
  const nodes: Record<string, Point> = { [`${prefix}hub`]: { x: 0, y: 0 } };
  const links: [string, string][] = [];
  for (let a = 0; a < arms; a++) {
    const angle = (a * 2 * Math.PI) / arms;
    let previous = `${prefix}hub`;
    for (let k = 1; k <= length; k++) {
      const id = `${prefix}${a}-${k}`;
      nodes[id] = { x: Math.cos(angle) * k * 180, y: Math.sin(angle) * k * 180 };
      links.push([previous, id]);
      previous = id;
    }
  }
  return { nodes, links };
}

describe('packFamilies with wide, sparse families', () => {
  it('always finds a spot: their reach, not their area, bounds the search', () => {
    // Found by review (2026-12-09): two such spiders made the first version throw, its search
    // bounded by the families' total AREA, which a long-armed family exceeds in reach.
    for (const [arms, length] of [
      [4, 50],
      [3, 80],
    ]) {
      const families = [spider('p', arms, length), spider('q', arms, length), chain('r', 3)];
      const { positions } = packFamilies(families);
      const p = Object.keys(families[0].nodes);
      const q = Object.keys(families[1].nodes);
      expect(Object.keys(positions)).toHaveLength(p.length + q.length + 3);
      expect(closest(p, q, positions)).toBeGreaterThan(4 * CELL);
    }
  }, 60_000);
});

describe('sowLoneStars', () => {
  it('sows each lone star clear of every family and of each other, inside the sky', () => {
    const { positions, near } = packFamilies([chain('a', 20), chain('b', 6), chain('c', 6)]);
    const lone = Array.from({ length: 30 }, (_, i) => `lone${i}`);
    const sown = sowLoneStars(lone, positions, near);
    expect(Object.keys(sown).sort()).toEqual([...lone].sort());
    const family = Object.keys(positions);
    for (const id of lone) {
      expect(closest([id], family, { ...positions, ...sown })).toBeGreaterThan(CELL);
    }
    expect(closest(['lone0'], lone.slice(1), sown)).toBeGreaterThan(CELL);
    expect(sowLoneStars([...lone].reverse(), positions, near)).toEqual(sown);
  });
});
