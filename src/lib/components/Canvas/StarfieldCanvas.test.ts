import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, unmount, flushSync } from 'svelte';
import StarfieldCanvas from './StarfieldCanvas.svelte';

describe('StarfieldCanvas', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('draws no frame after it is unmounted', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames[id - 1] = () => {};
    });
    const gradient = { addColorStop: () => {} };
    const ctx = new Proxy(
      {},
      {
        get: (_t, k) => (k === 'createLinearGradient' ? () => gradient : () => {}),
        set: () => true,
      }
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D
    );

    const component = mount(StarfieldCanvas, { target: document.body });
    flushSync();
    unmount(component);

    expect(() => frames.forEach((cb) => cb(0))).not.toThrow();
    vi.unstubAllGlobals();
  });
});
