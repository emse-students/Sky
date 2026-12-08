import { describe, it, expect } from 'vitest';
import { middlePromo, starPositions3D, PROMO_STEP } from './sky3d';
import type { Person } from '#lib/types/graph.js';

const person = (id: string, level: number | null): Person => ({ id, level, prenom: 'A', nom: 'B' });

describe('starPositions3D', () => {
  it('keeps the 2D layout (y flipped) and puts one promotion step between generations', () => {
    const people = [person('a', 2020), person('b', 2021), person('c', 2022)];
    const stars = starPositions3D(people, {
      a: { x: 10, y: 20 },
      b: { x: 30, y: 40 },
      c: { x: 50, y: 60 },
    });
    expect(middlePromo(people)).toBe(2021);
    expect(stars.map((s) => [s.x, s.y])).toEqual([
      [10, -20],
      [30, -40],
      [50, -60],
    ]);
    expect(stars.map((s) => s.z)).toEqual([PROMO_STEP, 0, -PROMO_STEP]);
  });

  it('places a star with no promotion near the middle plane, the same way every time', () => {
    const people = [person('x', null), person('y', 2000)];
    const at = { x: { x: 0, y: 0 }, y: { x: 0, y: 0 } };
    const first = starPositions3D(people, at);
    expect(Math.abs(first[0].z)).toBeLessThanOrEqual(300);
    expect(starPositions3D(people, at)).toEqual(first);
  });

  it('skips a person with no 2D position', () => {
    expect(starPositions3D([person('a', 2020)], {})).toEqual([]);
  });
});
