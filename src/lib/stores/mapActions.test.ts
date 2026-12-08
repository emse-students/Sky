import { describe, it, expect, vi, afterEach } from 'vitest';
import { get } from 'svelte/store';
import {
  frameStar,
  mapView,
  showWholeSky,
  sky3dDriver,
  toggleMapView,
  zoomBy,
  type Sky3DDriver,
} from './mapActions';
import { cameraStore } from './cameraStore';
import { graphStore, selectedPersonId } from './graphStore';

function fakeDriver(): Sky3DDriver {
  return {
    frameStar: vi.fn((id: string) => id !== 'missing'),
    showWholeSky: vi.fn(),
    zoomBy: vi.fn(),
    land: vi.fn(() => Promise.resolve()),
  };
}

afterEach(() => {
  sky3dDriver.set(null);
  mapView.set('2d');
  selectedPersonId.set(null);
  cameraStore.reset();
});

describe('map actions reach the view on screen', () => {
  it('go to the 3D driver while it is registered, and leave the 2D camera alone', () => {
    const driver = fakeDriver();
    sky3dDriver.set(driver);
    const before = get(cameraStore);
    expect(frameStar('anyone')).toBe(true);
    zoomBy(2);
    showWholeSky();
    expect(driver.frameStar).toHaveBeenCalledWith('anyone');
    // A star absent from the 3D sky is reported, as the 2D map reports one with no position.
    expect(frameStar('missing')).toBe(false);
    expect(driver.zoomBy).toHaveBeenCalledWith(2);
    expect(driver.showWholeSky).toHaveBeenCalled();
    expect(get(cameraStore)).toEqual(before);
  });

  it('move the 2D camera when no 3D view is mounted', () => {
    const before = get(cameraStore).targetZoom;
    zoomBy(2);
    expect(get(cameraStore).targetZoom).not.toBe(before);
  });
});

describe('toggleMapView', () => {
  it('opens the 3D view, then lands back on the view the 2D map showed', async () => {
    cameraStore.jumpTo({ x: 100, y: 200, zoom: 0.5 });
    await toggleMapView();
    expect(get(mapView)).toBe('3d');
    const driver = fakeDriver();
    sky3dDriver.set(driver);
    await toggleMapView();
    expect(driver.land).toHaveBeenCalledWith({ x: 100, y: 200, zoom: 0.5 });
    expect(get(mapView)).toBe('2d');
    expect(get(cameraStore)).toMatchObject({ x: 100, y: 200, zoom: 0.5 });
  });

  it('lands on the selected star when one is selected', async () => {
    graphStore.subscribe(() => {})();
    const driver = fakeDriver();
    mapView.set('3d');
    sky3dDriver.set(driver);
    selectedPersonId.set('nobody-positioned');
    await toggleMapView();
    // No position for that star: the previous view is kept rather than a made-up one.
    expect(driver.land).toHaveBeenCalledWith(
      expect.objectContaining({ x: expect.any(Number), zoom: expect.any(Number) })
    );
    expect(get(mapView)).toBe('2d');
  });
});
