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
import { selectedPersonId } from './graphStore';

function fakeDriver(): Sky3DDriver {
  return {
    frameStar: vi.fn((id: string) => id !== 'missing'),
    showWholeSky: vi.fn(),
    zoomBy: vi.fn(),
  };
}

afterEach(() => {
  sky3dDriver.set(null);
  mapView.set('2d');
  selectedPersonId.set(null);
  cameraStore.reset();
});

describe('map actions reach the map', () => {
  it('go to its driver while it is up, and leave the stored view alone', () => {
    const driver = fakeDriver();
    sky3dDriver.set(driver);
    const before = get(cameraStore);
    expect(frameStar('anyone', true)).toBe(true);
    zoomBy(2);
    showWholeSky();
    // No position for 'anyone' in an empty graph: the map is told, with no flat view to go to.
    expect(driver.frameStar).toHaveBeenCalledWith('anyone', null, true);
    // A star absent from the sky is reported.
    expect(frameStar('missing')).toBe(false);
    expect(driver.zoomBy).toHaveBeenCalledWith(2);
    expect(driver.showWholeSky).toHaveBeenCalled();
    expect(get(cameraStore)).toEqual(before);
  });

  it('before the map is up, leave a zoom alone and report a star with no position', () => {
    const before = get(cameraStore);
    zoomBy(2);
    expect(frameStar('nobody-positioned')).toBe(false);
    expect(get(cameraStore)).toEqual(before);
  });
});

describe('toggleMapView', () => {
  it('flips between the flat map and the 3D sky; the map does the motion', () => {
    toggleMapView();
    expect(get(mapView)).toBe('3d');
    toggleMapView();
    expect(get(mapView)).toBe('2d');
  });
});
