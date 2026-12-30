/**
 * In-process graph layout for the Sky star map, replacing the former Python
 * (networkx) script. Given the people ids and the parrainage edges, it produces
 * a { id: {x, y} } position map:
 *   1. each connected component (>= 2 people) is laid out with ForceAtlas2,
 *      recentered on its centroid and rescaled to a consistent edge length;
 *   2. the families nest by their real silhouettes into one compact galaxy, and
 *   3. lone people (no link) are sown in the gaps between them (`galaxy.ts`).
 *
 * A family whose ForceAtlas2 drawing has crossings is repaired locally, keeping
 * its look: see `untangle.ts`.
 *
 * Pure and dependency-light (no DB, no filesystem): the caller reads the graph
 * and writes positions.json. Deterministic (hash-based scatter, fixed iteration
 * counts) so repeated runs on the same graph are stable.
 */

import Graph from 'graphology';
import { connectedComponents } from 'graphology-components';
import forceAtlas2 from 'graphology-layout-forceatlas2';
import { circular } from 'graphology-layout';
import { packFamilies, sowLoneStars, type Family } from './galaxy';
import { isPlanar } from './planarity';
import { untangle } from './untangle';

export interface Point {
  x: number;
  y: number;
}

/** Families already drawn, by signature (see `layoutGraph`). Owned by the caller, one per process. */
export type FamilyCache = Map<string, Family>;

/**
 * What a family's drawing depends on, in full: its people in discovery order and ITS links exactly
 * as they were fed to the graph - same order, same direction. ForceAtlas2 and the rescale read
 * `graph.neighbors` (insertion order), and a reversed or reordered link changes that order, hence
 * (in floating point) the drawing. Equal signatures therefore give a byte-identical drawing, so a
 * cache hit is provably the cold run's answer. A cosmetic difference (a link re-added reversed)
 * only costs a redraw, never a wrong drawing.
 */
function familySignature(comp: string[], links: [string, string][]): string {
  return `${comp.join('\u0000')}\u0001${links.map(([a, b]) => `${a}>${b}`).join('\u0000')}`;
}

/** Desired distance between two linked stars after normalization. */
const TARGET_EDGE_LENGTH = 180;

/**
 * Compute a position for every node. `edges` are undirected pairs; unknown
 * endpoints and self-loops are ignored. Returns an empty map for an empty graph.
 */
export function layoutGraph(
  nodeIds: string[],
  edges: [string, string][],
  cache?: FamilyCache
): Record<string, Point> {
  const graph = new Graph({
    type: 'undirected',
    multi: false,
    allowSelfLoops: false,
  });
  for (const id of nodeIds) {
    if (!graph.hasNode(id)) {
      graph.addNode(id);
    }
  }
  /** The links the graph actually took, in the order and direction it took them. */
  const accepted: [string, string][] = [];
  for (const [a, b] of edges) {
    if (a === b || !graph.hasNode(a) || !graph.hasNode(b)) {
      continue;
    }
    if (!graph.hasEdge(a, b)) {
      graph.addUndirectedEdge(a, b);
      accepted.push([a, b]);
    }
  }

  if (graph.order === 0) {
    return {};
  }

  const components = connectedComponents(graph);
  const connected = components.filter((c) => c.length >= 2);
  const isolated = components.filter((c) => c.length === 1).map((c) => c[0]);

  // Each family is laid out on its own and the result depends on ITS nodes and links only (the
  // component's first node is its smallest id, the node list being id-ordered), so a family whose
  // signature is unchanged keeps its drawing: only the packing below sees the whole sky. A run
  // keeps the families it just met and forgets the others, so the cache never outgrows the sky.
  const kept: FamilyCache = new Map();
  let reused = 0;
  const familyOf = new Map<string, number>();
  connected.forEach((comp, i) => comp.forEach((n) => familyOf.set(n, i)));
  const linksOf: [string, string][][] = connected.map(() => []);
  for (const link of accepted) linksOf[familyOf.get(link[0])!].push(link);
  const laidOut = connected.map((comp, i) => {
    const signature = familySignature(comp, linksOf[i]);
    const known = cache?.get(signature);
    if (known) reused += 1;
    const family = known ?? layoutComponent(graph, comp);
    kept.set(signature, family);
    return family;
  });
  if (cache) {
    cache.clear();
    for (const [k, v] of kept) cache.set(k, v);
    console.debug(
      `[Positions] ${connected.length} families, reused ${reused} (cache holds ${cache.size})`
    );
  }

  const { positions, near } = packFamilies(laidOut);
  return { ...positions, ...sowLoneStars(isolated, positions, near) };
}

/**
 * Lay out one connected component: ForceAtlas2 from a circular seed, then
 * recenter on the centroid and rescale so the average edge length equals
 * TARGET_EDGE_LENGTH. Returns the local positions and the family's links.
 */
function layoutComponent(graph: Graph, comp: string[]): Family {
  const sub = new Graph({
    type: 'undirected',
    multi: false,
    allowSelfLoops: false,
  });
  for (const n of comp) {
    sub.addNode(n);
  }
  for (const n of comp) {
    for (const nb of graph.neighbors(n)) {
      // `n < nb` dedupes the undirected pair; both endpoints are in this component.
      if (sub.hasNode(nb) && n < nb && !sub.hasEdge(n, nb)) {
        sub.addUndirectedEdge(n, nb);
      }
    }
  }

  circular.assign(sub, { scale: comp.length * 20 });
  const iterations = comp.length < 50 ? 200 : comp.length < 200 ? 400 : 600;
  forceAtlas2.assign(sub, {
    iterations,
    settings: forceAtlas2.inferSettings(sub),
  });

  const raw: Record<string, Point> = {};
  let cx = 0;
  let cy = 0;
  sub.forEachNode((n, attr) => {
    const p = { x: attr.x as number, y: attr.y as number };
    raw[n] = p;
    cx += p.x;
    cy += p.y;
  });
  const count = comp.length;
  cx /= count;
  cy /= count;

  // Average edge length in the raw layout drives the rescale factor.
  let edgeSum = 0;
  let edgeCount = 0;
  sub.forEachEdge((_e, _a, source, target) => {
    const s = raw[source];
    const t = raw[target];
    edgeSum += Math.hypot(s.x - t.x, s.y - t.y);
    edgeCount++;
  });
  const avgEdge = edgeCount > 0 ? edgeSum / edgeCount : 0;
  const scale = avgEdge > 1e-6 ? TARGET_EDGE_LENGTH / avgEdge : 1;

  const scaled: Record<string, Point> = {};
  for (const [id, p] of Object.entries(raw)) {
    scaled[id] = { x: (p.x - cx) * scale, y: (p.y - cy) * scale };
  }
  const links = sub.mapEdges((_e, _a, source, target) => [source, target] as [string, string]);
  return { nodes: untangleComponent(comp, links, scaled), links };
}

/**
 * Remove the crossings of a family's ForceAtlas2 drawing by local moves (`untangle`), keeping its
 * look. Crossings that remain are reported with the one fact that tells their cause apart: a
 * family that is not planar has no crossing-free drawing at all; a planar one means the local
 * repair stopped short.
 */
function untangleComponent(
  comp: string[],
  links: [string, string][],
  drawing: Record<string, Point>
): Record<string, Point> {
  const { pos, before, after, capped } = untangle(comp, links, drawing, TARGET_EDGE_LENGTH);
  if (before === 0) {
    return pos;
  }
  if (after === 0) {
    console.debug(
      `[Positions] Untangled a family of ${comp.length} people: ${before} crossings removed`
    );
    return pos;
  }
  const why = capped
    ? 'the repair reached its move limit'
    : 'the local repair found no further move';
  let planar: boolean | null;
  try {
    planar = isPlanar({ nodes: comp, edges: links });
  } catch (e) {
    // The test recurses once per level of its depth-first search: a family deep enough to
    // exhaust the stack loses only this verdict, never its layout.
    if (!(e instanceof RangeError)) {
      throw e;
    }
    planar = null;
  }
  const verdict =
    planar === null
      ? 'too deep to test for planarity'
      : planar
        ? 'planar, so zero was reachable'
        : 'not planar, so zero is out of reach for any drawing';
  console.warn(
    `[Positions] A family of ${comp.length} people keeps ${after} of its ${before} crossings: ${why}; ${verdict}`
  );
  return pos;
}
