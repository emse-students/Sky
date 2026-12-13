/**
 * Untangling one family's drawing: remove the crossings ForceAtlas2 left, without redrawing it.
 *
 * ForceAtlas2 gives the map its organic look but nothing in it forbids two links from crossing.
 * `untangle` keeps that drawing and repairs it locally. A crossing involves four stars; for each,
 * it tries to move the star TOGETHER WITH ITS BRANCH (everything that hangs off it through the link
 * it shares with the crossing, when that link is a bridge) by a rigid translation or a rotation
 * around the anchor, and keeps the candidate that removes the most crossings. Only a move that
 * STRICTLY lowers the count is applied, so the loop ends after at most as many moves as there were
 * crossings - a proof, not a timeout. A move may not drop a star onto another one either.
 *
 * It can stop with crossings left when no single move helps (a local minimum); `positions.ts`
 * then says whether the family could have had none at all (`isPlanar`). Deterministic: candidates
 * are tried in a fixed order, ties keep the first. Pure: no DB, no filesystem.
 */

export interface Point {
  x: number;
  y: number;
}

const orient = (a: Point, b: Point, c: Point): number =>
  Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));

const within = (p: Point, q: Point, r: Point): boolean =>
  Math.min(p.x, q.x) <= r.x &&
  r.x <= Math.max(p.x, q.x) &&
  Math.min(p.y, q.y) <= r.y &&
  r.y <= Math.max(p.y, q.y);

/** True when segments ab and cd share any point (a proper crossing or a touch). */
function segmentsMeet(a: Point, b: Point, c: Point, d: Point): boolean {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (o1 * o2 < 0 && o3 * o4 < 0) {
    return true;
  }
  return (
    (o1 === 0 && within(a, b, c)) ||
    (o2 === 0 && within(a, b, d)) ||
    (o3 === 0 && within(c, d, a)) ||
    (o4 === 0 && within(c, d, b))
  );
}

/**
 * True when two links conflict: they meet away from a shared star, or, sharing one, run along
 * each other (collinear and pointing the same way).
 */
function linksConflict(
  [a, b]: [string, string],
  [c, d]: [string, string],
  at: (v: string) => Point
): boolean {
  const shared = a === c || a === d ? a : b === c || b === d ? b : null;
  if (shared === null) {
    return segmentsMeet(at(a), at(b), at(c), at(d));
  }
  const p = at(shared);
  const u = at(shared === a ? b : a);
  const w = at(shared === c ? d : c);
  return orient(p, u, w) === 0 && (u.x - p.x) * (w.x - p.x) + (u.y - p.y) * (w.y - p.y) > 0;
}

/** Number of pairs of links that conflict in `pos` (0 means a crossing-free drawing). */
export function countCrossings(edges: [string, string][], pos: Record<string, Point>): number {
  let n = 0;
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      if (linksConflict(edges[i], edges[j], (v) => pos[v])) {
        n++;
      }
    }
  }
  return n;
}

/** Uniform grid of ids by bounding box; `query` returns each id once. */
class Grid {
  private readonly cells = new Map<string, number[]>();

  constructor(private readonly size: number) {}

  private range(lo: number, hi: number): [number, number] {
    return [Math.floor(lo / this.size), Math.floor(hi / this.size)];
  }

  insert(id: number, minX: number, minY: number, maxX: number, maxY: number): void {
    const [i0, i1] = this.range(minX, maxX);
    const [j0, j1] = this.range(minY, maxY);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const key = `${i},${j}`;
        const list = this.cells.get(key);
        if (list) {
          list.push(id);
        } else {
          this.cells.set(key, [id]);
        }
      }
    }
  }

  query(minX: number, minY: number, maxX: number, maxY: number): Set<number> {
    const out = new Set<number>();
    const [i0, i1] = this.range(minX, maxX);
    const [j0, j1] = this.range(minY, maxY);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        for (const id of this.cells.get(`${i},${j}`) ?? []) {
          out.add(id);
        }
      }
    }
    return out;
  }
}

/** Largest share of the family one move may carry: beyond it the move redraws, it does not repair. */
const MAX_BRANCH_SHARE = 0.25;
/** Translation lengths tried, in ideal link lengths, along 16 directions. */
const SHIFTS = [0.1, 0.25, 0.5, 1, 2, 4];
/** Rotations tried around the anchor, in sixteenths of a turn, both ways. */
const TURNS = [1, 2, 3, 4, 5, 6, 7, 8];
/**
 * Most moves one call applies. Each move rescans every pair of links, and this runs on the server's
 * event loop after every graph edit: production needs about ten, so this bounds the worst case
 * (a family drawn with hundreds of crossings) without touching the ordinary one.
 */
const MAX_MOVES = 64;
/** A moved star must stay this far (in ideal link lengths) from every star that did not move. */
const MIN_GAP = 0.3;

/** The result of `untangle`: the repaired drawing and the crossing counts around it. */
export interface Untangled {
  pos: Record<string, Point>;
  before: number;
  /** Counted again on the final drawing, not carried from the moves. */
  after: number;
  /** True when the repair stopped on `MAX_MOVES` rather than on a drawing no move improves. */
  capped: boolean;
}

/**
 * Remove crossings from a drawing of ONE connected family by local moves (see the file comment).
 * `k` is the ideal link length the drawing was scaled to. `start` is not modified.
 */
export function untangle(
  nodes: string[],
  edges: [string, string][],
  start: Record<string, Point>,
  k: number
): Untangled {
  const pos: Record<string, Point> = {};
  for (const v of nodes) {
    pos[v] = { ...start[v] };
  }
  const adj = new Map<string, string[]>(nodes.map((v) => [v, []]));
  const incident = new Map<string, number[]>(nodes.map((v) => [v, []]));
  edges.forEach(([a, b], e) => {
    adj.get(a)!.push(b);
    adj.get(b)!.push(a);
    incident.get(a)!.push(e);
    incident.get(b)!.push(e);
  });
  const maxBranch = Math.max(1, Math.floor(nodes.length * MAX_BRANCH_SHARE));

  /** The stars on v's side of the link v-anchor if it is a bridge and that side is small, else [v]. */
  const branch = (v: string, anchor: string): string[] => {
    const seen = new Set([v]);
    const queue = [v];
    for (let i = 0; i < queue.length; i++) {
      for (const w of adj.get(queue[i])!) {
        if (queue[i] === v && w === anchor) {
          continue;
        }
        if (w === anchor) {
          return [v]; // v-anchor is not a bridge
        }
        if (!seen.has(w)) {
          if (seen.size >= maxBranch) {
            return [v]; // too large a share of the family
          }
          seen.add(w);
          queue.push(w);
        }
      }
    }
    return queue;
  };

  const before = countCrossings(edges, pos);
  let total = before;
  let moves = 0;
  // Each applied move lowers `total` by at least one, so this runs at most `before` times.
  while (total > 0 && moves < MAX_MOVES) {
    const edgeGrid = new Grid(k * 2);
    edges.forEach(([a, b], e) => {
      edgeGrid.insert(
        e,
        Math.min(pos[a].x, pos[b].x),
        Math.min(pos[a].y, pos[b].y),
        Math.max(pos[a].x, pos[b].x),
        Math.max(pos[a].y, pos[b].y)
      );
    });
    const starGrid = new Grid(k);
    nodes.forEach((v, i) => starGrid.insert(i, pos[v].x, pos[v].y, pos[v].x, pos[v].y));

    /**
     * The crossings a rigid move of `moved` can change, with the moved stars at `at`. A link with
     * both ends moved keeps its relation to every other such link, so only two kinds of pair are
     * counted: a moving link against a still one (the grid holds the still links where they are,
     * so the query is complete), and a boundary link (one end moved) against a moving link.
     */
    const changeable = (moved: Set<string>, at: (v: string) => Point): number => {
      const moving = new Set<number>();
      const boundary: number[] = [];
      for (const v of moved) {
        for (const e of incident.get(v)!) {
          if (!moving.has(e)) {
            moving.add(e);
            const [a, b] = edges[e];
            if (!moved.has(a) || !moved.has(b)) {
              boundary.push(e);
            }
          }
        }
      }
      let n = 0;
      for (const e of moving) {
        const pa = at(edges[e][0]);
        const pb = at(edges[e][1]);
        const near = edgeGrid.query(
          Math.min(pa.x, pb.x),
          Math.min(pa.y, pb.y),
          Math.max(pa.x, pb.x),
          Math.max(pa.y, pb.y)
        );
        for (const c of near) {
          if (!moving.has(c) && linksConflict(edges[e], edges[c], at)) {
            n++;
          }
        }
      }
      boundary.forEach((e, i) => {
        for (const c of moving) {
          // A pair of two boundary links is counted once, from the first of them.
          if (c === e || (boundary.indexOf(c) !== -1 && boundary.indexOf(c) <= i)) {
            continue;
          }
          if (linksConflict(edges[e], edges[c], at)) {
            n++;
          }
        }
      });
      return n;
    };

    let best: { gain: number; to: Record<string, Point> } | null = null;

    /** Keep the move if it removes more crossings than the best so far and lands on no star. */
    const consider = (moved: Set<string>, was: number, to: Record<string, Point>): void => {
      const gain = was - changeable(moved, (w) => to[w] ?? pos[w]);
      if (gain <= 0 || (best !== null && gain <= best.gain)) {
        return;
      }
      const gap = MIN_GAP * k;
      for (const w of moved) {
        const p = to[w];
        for (const s of starGrid.query(p.x - gap, p.y - gap, p.x + gap, p.y + gap)) {
          const other = nodes[s];
          if (!moved.has(other) && Math.hypot(pos[other].x - p.x, pos[other].y - p.y) < gap) {
            return;
          }
        }
      }
      best = { gain, to };
    };

    const tried = new Set<string>();
    for (let i = 0; i < edges.length; i++) {
      for (let j = i + 1; j < edges.length; j++) {
        if (!linksConflict(edges[i], edges[j], (v) => pos[v])) {
          continue;
        }
        const ends = [edges[i][0], edges[i][1], edges[j][0], edges[j][1]];

        // Each of the four stars, alone, then carried with its branch as seen from each of its
        // neighbours (the anchor, around which a rotation turns): shifted or turned rigidly.
        const groups = ends.flatMap((v) => [
          { v, anchor: adj.get(v)![0], alone: true },
          ...adj.get(v)!.map((w) => ({ v, anchor: w, alone: false })),
        ]);
        for (const { v, anchor, alone } of groups) {
          const key = `${v}\u0000${anchor}\u0000${alone}`;
          if (tried.has(key)) {
            continue;
          }
          tried.add(key);
          const list = alone ? [v] : branch(v, anchor);
          const moved = new Set(list);
          const was = changeable(moved, (w) => pos[w]);
          const motions: ((p: Point) => Point)[] = [];
          for (const r of SHIFTS) {
            for (let d = 0; d < 16; d++) {
              const dx = Math.cos((d * Math.PI) / 8) * r * k;
              const dy = Math.sin((d * Math.PI) / 8) * r * k;
              motions.push((p) => ({ x: p.x + dx, y: p.y + dy }));
            }
          }
          const o = pos[anchor];
          for (const t of TURNS) {
            for (const sign of [1, -1]) {
              const cos = Math.cos((sign * t * Math.PI) / 8);
              const sin = Math.sin((sign * t * Math.PI) / 8);
              motions.push((p) => ({
                x: o.x + (p.x - o.x) * cos - (p.y - o.y) * sin,
                y: o.y + (p.x - o.x) * sin + (p.y - o.y) * cos,
              }));
            }
          }
          for (const f of motions) {
            const to: Record<string, Point> = {};
            for (const w of list) {
              to[w] = f(pos[w]);
            }
            consider(moved, was, to);
          }
        }
      }
    }
    const chosen = best as { gain: number; to: Record<string, Point> } | null;
    if (chosen === null) {
      break;
    }
    Object.assign(pos, chosen.to);
    total -= chosen.gain;
    moves++;
  }
  const after = countCrossings(edges, pos);
  if (after !== total) {
    // The moves' exact count and the final count disagree: a defect in `changeable`, not a fact
    // about the family. The final count is the one reported.
    console.error(`[Untangle] Tracked ${total} crossings but the drawing has ${after}`);
  }
  return { pos, before, after, capped: total > 0 && moves >= MAX_MOVES };
}
