/**
 * Layout cost at production scale, on a deterministic synthetic sky (no real data): one big family
 * (default 899 people), some mid families, pairs, and lone stars. Run: `bun scripts/bench-layout.ts [people]`.
 * Prints the phase timings of `layoutGraph` so a regression is visible without a profiler.
 */
import { layoutGraph, type FamilyCache } from '../src/lib/server/positions';

/** Deterministic PRNG (mulberry32), so every run builds the same graph. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function syntheticSky(total: number): { ids: string[]; edges: [string, string][] } {
  const rand = rng(42);
  const ids = Array.from({ length: total }, (_, i) => `p${String(i).padStart(6, '0')}`);
  const edges: [string, string][] = [];
  const family = (from: number, size: number) => {
    for (let i = 1; i < size; i++) {
      const parent = from + Math.floor(rand() * i);
      edges.push([ids[parent], ids[from + i]]);
    }
  };
  let at = 0;
  const big = Math.min(899, Math.floor(total * 0.47));
  family(at, big);
  at += big;
  while (at + 40 < total * 0.8) {
    const size = 3 + Math.floor(rand() * 37);
    family(at, size);
    at += size;
  }
  return { ids, edges };
}

if (import.meta.main) {
  const total = Number(process.argv[2] ?? 1910);
  const { ids, edges } = syntheticSky(total);
  const time = (label: string, f: () => Record<string, unknown>) => {
    const t = performance.now();
    const pos = f();
    console.log(
      `${label}: ${Math.round(performance.now() - t)} ms, ${Object.keys(pos).length} positioned`
    );
  };
  console.log(`${total} people, ${edges.length} links`);
  const cache: FamilyCache = new Map();
  time('cold (every family drawn)', () => layoutGraph(ids, edges, cache));
  // One write on a small family: link the last lone person to the last person of the last family.
  const touched: [string, string][] = [...edges, [ids[total - 1], ids[total - 400]]];
  time('after a write on a small family (warm cache)', () => layoutGraph(ids, touched, cache));
}
