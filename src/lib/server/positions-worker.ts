/**
 * Worker thread that runs the star-map layout, so the server's event loop never does: the layout
 * of a ~900-person family costs ~10 s of pure CPU, and on the main thread that froze every request.
 *
 * It keeps the drawn families between runs (`FamilyCache`), so a write that touches one family
 * redraws that family only; the packing of the whole sky is cheap by comparison.
 * Protocol: in `{ id, nodeIds, edges }`, out `{ id, positions }` or `{ id, error }`.
 */
import { layoutGraph, type FamilyCache, type Point } from './positions';

export interface LayoutRequest {
  id: number;
  nodeIds: string[];
  edges: [string, string][];
}
export type LayoutResponse =
  | { id: number; positions: Record<string, Point> }
  | { id: number; error: string };

const cache: FamilyCache = new Map();

self.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const { id, nodeIds, edges } = event.data;
  try {
    const positions = layoutGraph(nodeIds, edges, cache);
    self.postMessage({ id, positions } satisfies LayoutResponse);
  } catch (e) {
    cache.clear();
    self.postMessage({
      id,
      error: e instanceof Error ? e.message : String(e),
    } satisfies LayoutResponse);
  }
};
