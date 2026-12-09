import { describe, it, expect } from 'vitest';
import {
  FIT_FILL,
  fitView,
  focusView,
  FOCUS_MARGIN,
  FOCUS_ZOOM_MAX,
  FOCUS_ZOOM_MIN,
  LONE_STAR_ZOOM,
  MAX_ZOOM,
  SINGLE_STAR_ZOOM,
  type View,
} from './camera';

describe('fitView', () => {
  const vp = { width: 400, height: 800 };

  it('returns null for an empty graph', () => {
    expect(fitView([], vp)).toBeNull();
  });

  it('centres the graph and fits its larger side with a margin', () => {
    const view = fitView(
      [
        { x: -100, y: 0 },
        { x: 100, y: 50 },
      ],
      vp
    )!;
    expect(view.x).toBe(0);
    expect(view.y).toBe(25);
    // Width 200 against 400 px is the binding axis.
    expect(view.zoom).toBeCloseTo((400 * FIT_FILL) / 200);
  });

  it('centres the graph in the area the insets leave uncovered', () => {
    const insets = { top: 72, bottom: 240 };
    const view = fitView(
      [
        { x: 0, y: 0 },
        { x: 10, y: 1000 },
      ],
      vp,
      insets
    )!;
    // The graph centre (world y 500) lands at the centre of the visible band, not of the canvas.
    const screenY = (500 - view.y) * view.zoom + vp.height / 2;
    expect(screenY).toBeCloseTo(insets.top + (vp.height - insets.top - insets.bottom) / 2);
    expect(view.zoom).toBeCloseTo(((800 - 72 - 240) * FIT_FILL) / 1000);
  });

  it('uses the single-star zoom for one star, and never exceeds MAX_ZOOM', () => {
    expect(fitView([{ x: 3, y: 4 }], vp)).toEqual({ x: 3, y: 4, zoom: SINGLE_STAR_ZOOM });
    const tiny = fitView(
      [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
      vp
    )!;
    expect(tiny.zoom).toBe(MAX_ZOOM);
  });
});

describe('focusView', () => {
  const vp = { width: 400, height: 800 };
  /** Screen position of a world point under a view. */
  const onScreen = (v: View, p: { x: number; y: number }) => ({
    x: (p.x - v.x) * v.zoom + vp.width / 2,
    y: (p.y - v.y) * v.zoom + vp.height / 2,
  });

  it('centres a lone star at the lone-star zoom', () => {
    expect(focusView({ x: 3, y: 4 }, [{ x: 3, y: 4 }], vp)).toEqual({
      x: 3,
      y: 4,
      zoom: LONE_STAR_ZOOM,
    });
    expect(focusView({ x: 3, y: 4 }, [], vp).zoom).toBe(LONE_STAR_ZOOM);
  });

  it('fits the neighbourhood around the star, with the margin', () => {
    const star = { x: 0, y: 0 };
    const view = focusView(star, [star, { x: 300, y: 100 }], vp);
    // Half-extent 300 on x: the band (400 px) holds 2 x 300 x margin.
    expect(view.zoom).toBeCloseTo(400 / (2 * 300 * FOCUS_MARGIN));
    expect(onScreen(view, star)).toEqual({ x: 200, y: 400 });
  });

  it('puts the star at the centre of the free band, not of the screen', () => {
    // Phone: the chip ends 48 px down, the peek covers the bottom 168 px.
    const insets = { top: 48, bottom: 168 };
    const star = { x: 50, y: 50 };
    const view = focusView(star, [star, { x: 250, y: -150 }, { x: -100, y: 300 }], vp, insets);
    const at = onScreen(view, star);
    expect(at.x).toBeCloseTo(200);
    expect(at.y).toBeCloseTo(48 + (800 - 48 - 168) / 2);
  });

  it('shifts right of a left drawer (desktop)', () => {
    const wide = { width: 1440, height: 900 };
    const star = { x: 0, y: 0 };
    const view = focusView(star, [star, { x: 100, y: 100 }], wide, {
      top: 124,
      bottom: 0,
      left: 400,
    });
    expect((star.x - view.x) * view.zoom + wide.width / 2).toBeCloseTo(400 + (1440 - 400) / 2);
  });

  it('caps the zoom to the focus range', () => {
    const huge = focusView(
      { x: 0, y: 0 },
      [
        { x: 0, y: 0 },
        { x: 1e6, y: 0 },
      ],
      vp
    );
    expect(huge.zoom).toBe(FOCUS_ZOOM_MIN);
    const tiny = focusView(
      { x: 0, y: 0 },
      [
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ],
      vp
    );
    expect(tiny.zoom).toBe(FOCUS_ZOOM_MAX);
  });
});
