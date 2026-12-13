import { writable } from 'svelte/store';
import type { View } from '#lib/utils/camera.js';

/** Zoomed out on the whole sky, until the map or the landing says otherwise. */
const DEFAULT_VIEW: View = { x: 0, y: 0, zoom: 0.05 };

/**
 * What the map shows, as a flat view (`View`: the world point at the screen centre and the scale).
 * The map (`Sky3DCanvas`) writes it on every frame it draws; the starfield's parallax reads it, and
 * the map starts from it when it mounts - so a view set before the map is up (the landing on one's
 * own star, three.js still loading) is where the map opens.
 */
function createCameraStore() {
  const { subscribe, set } = writable<View>(DEFAULT_VIEW);
  return {
    subscribe,
    reset: () => set(DEFAULT_VIEW),
    /** Put the map on `view`. */
    jumpTo: (view: View) => set({ x: view.x, y: view.y, zoom: view.zoom }),
  };
}

export const cameraStore = createCameraStore();
