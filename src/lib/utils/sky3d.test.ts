import { describe, it, expect } from 'vitest';
import {
  easeInOut,
  placeLabels,
  ViewSwitch,
  middlePromo,
  starPositions3D,
  topDownCamera,
  viewFromTopDown,
  PROMO_STEP,
} from './sky3d';
import type { Person } from '#lib/types/graph.js';

const person = (id: string, level: number | null): Person => ({ id, level, prenom: 'A', nom: 'B' });

describe('starPositions3D', () => {
  it('keeps the 2D layout (y flipped) and brings recent promotions towards the viewer', () => {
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
    // The viewer looks down from +z: the most recent promotion is the highest.
    expect(stars.map((s) => s.z)).toEqual([-PROMO_STEP, 0, PROMO_STEP]);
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

describe('the 2D view and the top-down 3D camera', () => {
  it('correspond exactly, both ways', () => {
    const viewport = { width: 393, height: 852 };
    const view = { x: 1200, y: -340, zoom: 0.37 };
    const { target, eye } = topDownCamera(view, viewport);
    expect(target).toEqual({ x: 1200, y: 340, z: 0 });
    expect(eye.x).toBe(target.x);
    expect(eye.y).toBe(target.y);
    const back = viewFromTopDown(target, eye.z, viewport);
    expect(back.x).toBe(view.x);
    expect(back.y).toBe(view.y);
    expect(back.zoom).toBeCloseTo(view.zoom, 10);
  });

  it('puts the camera twice as far for half the zoom', () => {
    const viewport = { width: 1400, height: 900 };
    const near = topDownCamera({ x: 0, y: 0, zoom: 1 }, viewport).eye.z;
    const far = topDownCamera({ x: 0, y: 0, zoom: 0.5 }, viewport).eye.z;
    expect(far).toBeCloseTo(2 * near, 10);
  });
});

describe('easeInOut', () => {
  it('starts at 0, ends at 1, passes the middle at the middle, and clamps', () => {
    expect(easeInOut(0)).toBe(0);
    expect(easeInOut(1)).toBe(1);
    expect(easeInOut(0.5)).toBe(0.5);
    expect(easeInOut(-1)).toBe(0);
    expect(easeInOut(2)).toBe(1);
  });
});

describe('placeLabels', () => {
  const at = (
    key: number,
    x: number,
    y: number,
    kind: 'selected' | 'family' | 'near',
    text = 'NAME Someone'
  ) => ({
    key,
    text,
    x,
    y,
    kind,
  });

  it('keeps the most important name when two would overlap, and names a star once', () => {
    const kept = placeLabels(
      [
        at(1, 100, 100, 'selected'),
        at(2, 110, 102, 'family'),
        at(1, 300, 300, 'near'),
        at(3, 400, 100, 'family'),
      ],
      10
    );
    expect(kept.map((l) => l.key)).toEqual([1, 3]);
  });

  it('keeps at most `maxNear` names of nearby stars', () => {
    const many = Array.from({ length: 10 }, (_, i) => at(i, i * 200, 0, 'near', 'X'));
    expect(placeLabels(many, 3)).toHaveLength(3);
  });
});

describe('ViewSwitch', () => {
  it('runs one motion per change, and nothing when the view is already shown', () => {
    const s = new ViewSwitch('2d');
    expect(s.want('2d')).toBeNull();
    expect(s.want('3d')).toBe('rise');
    expect(s.busy).toBe(true);
    expect(s.view).toBe('2d');
    expect(s.arrived()).toBeNull();
    expect(s.view).toBe('3d');
    expect(s.busy).toBe(false);
    expect(s.want('2d')).toBe('settle');
    expect(s.arrived()).toBeNull();
    expect(s.view).toBe('2d');
  });

  it('a double tap during a motion ends on the view last asked for', () => {
    // Found by review (2026-12-09): asked again mid-flight, the map ended on the other view than
    // the button showed, or flat controls on a half-lifted sky.
    const s = new ViewSwitch('2d');
    expect(s.want('3d')).toBe('rise');
    expect(s.want('2d')).toBeNull(); // waits for the rise
    expect(s.arrived()).toBe('settle'); // then comes back
    expect(s.arrived()).toBeNull();
    expect(s.view).toBe('2d');

    expect(s.want('3d')).toBe('rise');
    expect(s.want('2d')).toBeNull();
    expect(s.want('3d')).toBeNull(); // back to the running motion's own end
    expect(s.arrived()).toBeNull();
    expect(s.view).toBe('3d');
  });

  it('opens in the view asked: a map mounted in 3D rises from flat', () => {
    const s = new ViewSwitch('2d');
    expect(s.want('3d')).toBe('rise');
  });
});
