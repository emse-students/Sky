import { describe, it, expect } from 'vitest';
import { countCrossings, untangle, type Point } from '../src/lib/server/untangle';
import { isPlanar } from '../src/lib/server/planarity';
import { layoutGraph } from '../src/lib/server/positions';

/** Every pair of `ids` as an edge list. */
const complete = (ids: string[]): [string, string][] =>
  ids.flatMap((a, i) => ids.slice(i + 1).map((b) => [a, b] as [string, string]));

/** A deterministic pseudo-random source (no Math.random: the tests must replay). */
const lcg = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

describe('countCrossings', () => {
  it('counts two links that cross, and not two that only share a star', () => {
    const pos: Record<string, Point> = {
      a: { x: 0, y: 0 },
      b: { x: 10, y: 10 },
      c: { x: 0, y: 10 },
      d: { x: 10, y: 0 },
    };
    expect(
      countCrossings(
        [
          ['a', 'b'],
          ['c', 'd'],
        ],
        pos
      )
    ).toBe(1);
    expect(
      countCrossings(
        [
          ['a', 'b'],
          ['a', 'c'],
        ],
        pos
      )
    ).toBe(0);
  });

  it('counts a star lying on a link, and two links from one star running along each other', () => {
    const pos: Record<string, Point> = {
      a: { x: 0, y: 0 },
      b: { x: 10, y: 0 },
      c: { x: 5, y: 0 },
      d: { x: 5, y: 5 },
    };
    expect(
      countCrossings(
        [
          ['a', 'b'],
          ['c', 'd'],
        ],
        pos
      )
    ).toBe(1);
    expect(
      countCrossings(
        [
          ['a', 'b'],
          ['a', 'c'],
        ],
        pos
      )
    ).toBe(1);
  });
});

describe('isPlanar', () => {
  it('refuses the two graphs every non-planar graph contains', () => {
    expect(
      isPlanar({ nodes: ['1', '2', '3', '4', '5'], edges: complete(['1', '2', '3', '4', '5']) })
    ).toBe(false);
    const k33: [string, string][] = ['a', 'b', 'c'].flatMap((x) =>
      ['x', 'y', 'z'].map((y) => [x, y] as [string, string])
    );
    expect(isPlanar({ nodes: ['a', 'b', 'c', 'x', 'y', 'z'], edges: k33 })).toBe(false);
  });

  it('accepts K4, a tree, a cycle, and K3,3 minus one link', () => {
    expect(isPlanar({ nodes: ['1', '2', '3', '4'], edges: complete(['1', '2', '3', '4']) })).toBe(
      true
    );
    expect(
      isPlanar({
        nodes: ['r', 'a', 'b', 'c'],
        edges: [
          ['r', 'a'],
          ['r', 'b'],
          ['b', 'c'],
        ],
      })
    ).toBe(true);
    expect(
      isPlanar({
        nodes: ['1', '2', '3'],
        edges: [
          ['1', '2'],
          ['2', '3'],
          ['3', '1'],
        ],
      })
    ).toBe(true);
    const k33: [string, string][] = ['a', 'b', 'c'].flatMap((x) =>
      ['x', 'y', 'z'].map((y) => [x, y] as [string, string])
    );
    expect(isPlanar({ nodes: ['a', 'b', 'c', 'x', 'y', 'z'], edges: k33.slice(1) })).toBe(true);
  });

  it('agrees with Euler on random graphs: more than 3n - 6 links is never planar', () => {
    const rnd = lcg(11);
    for (let g = 0; g < 50; g++) {
      const n = 5 + Math.floor(rnd() * 8);
      const nodes = Array.from({ length: n }, (_, i) => `n${i}`);
      const edges = complete(nodes).filter(() => rnd() < 0.8);
      if (edges.length > 3 * n - 6) {
        expect(isPlanar({ nodes, edges })).toBe(false);
      }
    }
  });
});

describe('untangle', () => {
  it('moves a crossing branch off a link and leaves zero crossings', () => {
    // A path a-b-c-d, and a leaf e hanging off b drawn across the link c-d.
    const edges: [string, string][] = [
      ['a', 'b'],
      ['b', 'c'],
      ['c', 'd'],
      ['b', 'e'],
    ];
    const start: Record<string, Point> = {
      a: { x: 0, y: 0 },
      b: { x: 180, y: 0 },
      c: { x: 360, y: 0 },
      d: { x: 360, y: 180 },
      e: { x: 450, y: 90 },
    };
    const { pos, before, after } = untangle(['a', 'b', 'c', 'd', 'e'], edges, start, 180);
    expect(before).toBe(1);
    expect(after).toBe(0);
    expect(countCrossings(edges, pos)).toBe(0);
    expect(start.e).toEqual({ x: 450, y: 90 }); // the input is not modified
  });

  it('never adds a crossing, reports the exact count, and replays identically', () => {
    const rnd = lcg(5);
    for (let g = 0; g < 30; g++) {
      const n = 6 + Math.floor(rnd() * 14);
      const nodes = Array.from({ length: n }, (_, i) => `n${i}`);
      const edges: [string, string][] = [];
      for (let i = 1; i < n; i++) {
        edges.push([`n${Math.floor(rnd() * i)}`, `n${i}`]);
      }
      const start: Record<string, Point> = {};
      for (const v of nodes) {
        start[v] = { x: rnd() * 900, y: rnd() * 900 };
      }
      const first = untangle(nodes, edges, start, 180);
      expect(first.before).toBe(countCrossings(edges, start));
      expect(first.after).toBe(countCrossings(edges, first.pos));
      expect(first.after).toBeLessThanOrEqual(first.before);
      expect(untangle(nodes, edges, start, 180)).toEqual(first);
    }
  });
});

describe('layoutGraph', () => {
  it('positions every person, deterministically', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    const edges: [string, string][] = nodes
      .slice(1, 25)
      .map((v, i) => [nodes[Math.floor(i / 2)], v]);
    edges.push(['p20', 'p03'], ['p22', 'p07']); // adoptions closing cycles
    const a = layoutGraph(nodes, edges);
    expect(Object.keys(a).sort()).toEqual(nodes);
    expect(layoutGraph(nodes, edges)).toEqual(a);
  });
});
