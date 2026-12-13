/**
 * Planarity for the star map: can one family (a connected component of the godparent graph) be
 * drawn with straight links and no crossing at all?
 *
 * `isPlanar` is the left-right planarity test (U. Brandes, "The Left-Right Planarity Test", 2009).
 * By Fary's theorem a planar graph always has a straight-line drawing with no crossing, so the
 * answer separates the two reasons a family may keep a crossing on the map: the graph allows none
 * (planar: the untangling stopped short) or the graph forces one (not planar: no layout can help).
 * Deterministic. Pure: no DB, no filesystem.
 */

/** Undirected graph given as an ordered node list and pairs; order drives every tie-break. */
export interface SimpleGraph {
  nodes: string[];
  edges: [string, string][];
}

// ---------------------------------------------------------------------------------------------
// Left-right planarity test
// ---------------------------------------------------------------------------------------------

/** A directed edge of the DFS orientation, keyed `v\u0000w`. */
type Edge = string;
const SEP = '\u0000';
const edgeKey = (v: string, w: string): Edge => v + SEP + w;
const edgeHead = (e: Edge): string => e.slice(e.indexOf(SEP) + 1);
const edgeTail = (e: Edge): string => e.slice(0, e.indexOf(SEP));

interface Interval {
  low: Edge | null;
  high: Edge | null;
}

interface ConflictPair {
  left: Interval;
  right: Interval;
}

const emptyInterval = (): Interval => ({ low: null, high: null });
const isEmpty = (i: Interval): boolean => i.low === null && i.high === null;
const swap = (p: ConflictPair): void => {
  const t = p.left;
  p.left = p.right;
  p.right = t;
};

/** State of one run of the left-right test; one instance per call. */
class LeftRight {
  private readonly adj = new Map<string, string[]>();
  private readonly height = new Map<string, number>();
  private readonly parentEdge = new Map<string, Edge>();
  private readonly oriented = new Map<string, string[]>();
  private readonly orientedSet = new Set<Edge>();
  private readonly lowpt = new Map<Edge, number>();
  private readonly lowpt2 = new Map<Edge, number>();
  private readonly nesting = new Map<Edge, number>();
  private readonly ordered = new Map<string, string[]>();
  private readonly ref = new Map<Edge, Edge | null>();
  private readonly lowptEdge = new Map<Edge, Edge>();
  private readonly stackBottom = new Map<Edge, ConflictPair | null>();
  private readonly stack: ConflictPair[] = [];
  private readonly roots: string[] = [];

  constructor(private readonly graph: SimpleGraph) {
    for (const v of graph.nodes) {
      this.adj.set(v, []);
      this.oriented.set(v, []);
    }
    for (const [a, b] of graph.edges) {
      if (a === b) {
        continue;
      }
      this.adj.get(a)!.push(b);
      this.adj.get(b)!.push(a);
    }
  }

  run(): boolean {
    const n = this.graph.nodes.length;
    let m = 0;
    for (const list of this.adj.values()) {
      m += list.length;
    }
    m /= 2;
    // Euler: a simple planar graph has at most 3n - 6 edges; refuse early on denser ones.
    if (n > 2 && m > 3 * n - 6) {
      return false;
    }
    for (const v of this.graph.nodes) {
      if (!this.height.has(v)) {
        this.height.set(v, 0);
        this.roots.push(v);
        this.orient(v);
      }
    }
    this.sortByNesting();
    for (const v of this.roots) {
      if (!this.test(v)) {
        return false;
      }
    }
    return true;
  }

  private sortByNesting(): void {
    for (const [v, ws] of this.oriented) {
      // Array.prototype.sort is stable, so equal depths keep the insertion order.
      this.ordered.set(
        v,
        [...ws].sort((a, b) => this.nesting.get(edgeKey(v, a))! - this.nesting.get(edgeKey(v, b))!)
      );
    }
  }

  /** Phase 1: orient the graph by DFS and compute lowpoints and nesting depths. */
  private orient(v: string): void {
    const e = this.parentEdge.get(v) ?? null;
    const hv = this.height.get(v)!;
    for (const w of this.adj.get(v)!) {
      const vw = edgeKey(v, w);
      if (this.orientedSet.has(vw) || this.orientedSet.has(edgeKey(w, v))) {
        continue;
      }
      this.orientedSet.add(vw);
      this.oriented.get(v)!.push(w);
      this.lowpt.set(vw, hv);
      this.lowpt2.set(vw, hv);
      const hw = this.height.get(w);
      if (hw === undefined) {
        this.parentEdge.set(w, vw);
        this.height.set(w, hv + 1);
        this.orient(w);
      } else {
        this.lowpt.set(vw, hw);
      }
      let depth = 2 * this.lowpt.get(vw)!;
      if (this.lowpt2.get(vw)! < hv) {
        depth += 1; // chordal
      }
      this.nesting.set(vw, depth);
      if (e !== null) {
        const lv = this.lowpt.get(vw)!;
        const le = this.lowpt.get(e)!;
        if (lv < le) {
          this.lowpt2.set(e, Math.min(le, this.lowpt2.get(vw)!));
          this.lowpt.set(e, lv);
        } else if (lv > le) {
          this.lowpt2.set(e, Math.min(this.lowpt2.get(e)!, lv));
        } else {
          this.lowpt2.set(e, Math.min(this.lowpt2.get(e)!, this.lowpt2.get(vw)!));
        }
      }
    }
  }

  private top(): ConflictPair | null {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1] : null;
  }

  private conflicting(i: Interval, b: Edge): boolean {
    return !isEmpty(i) && this.lowpt.get(i.high!)! > this.lowpt.get(b)!;
  }

  private lowest(p: ConflictPair): number {
    if (isEmpty(p.left)) {
      return this.lowpt.get(p.right.low!)!;
    }
    if (isEmpty(p.right)) {
      return this.lowpt.get(p.left.low!)!;
    }
    return Math.min(this.lowpt.get(p.left.low!)!, this.lowpt.get(p.right.low!)!);
  }

  /** Phase 2: test the constraints; false as soon as the family cannot be planar. */
  private test(v: string): boolean {
    const e = this.parentEdge.get(v) ?? null;
    const ordered = this.ordered.get(v)!;
    for (const w of ordered) {
      const ei = edgeKey(v, w);
      this.stackBottom.set(ei, this.top());
      if (this.parentEdge.get(w) === ei) {
        if (!this.test(w)) {
          return false;
        }
      } else {
        this.lowptEdge.set(ei, ei);
        this.stack.push({ left: emptyInterval(), right: { low: ei, high: ei } });
      }
      if (this.lowpt.get(ei)! < this.height.get(v)!) {
        if (w === ordered[0]) {
          this.lowptEdge.set(e!, this.lowptEdge.get(ei)!);
        } else if (!this.addConstraints(ei, e!)) {
          return false;
        }
      }
    }
    if (e !== null) {
      this.removeBackEdges(e);
    }
    return true;
  }

  private addConstraints(ei: Edge, e: Edge): boolean {
    const p: ConflictPair = { left: emptyInterval(), right: emptyInterval() };
    do {
      const q = this.stack.pop()!;
      if (!isEmpty(q.left)) {
        swap(q);
      }
      if (!isEmpty(q.left)) {
        return false;
      }
      if (this.lowpt.get(q.right.low!)! > this.lowpt.get(e)!) {
        if (isEmpty(p.right)) {
          p.right = { ...q.right };
        } else {
          this.ref.set(p.right.low!, q.right.high);
        }
        p.right.low = q.right.low;
      } else {
        this.ref.set(q.right.low!, this.lowptEdge.get(e)!);
      }
    } while (this.top() !== this.stackBottom.get(ei));

    while (
      this.top() !== null &&
      (this.conflicting(this.top()!.left, ei) || this.conflicting(this.top()!.right, ei))
    ) {
      const q = this.stack.pop()!;
      if (this.conflicting(q.right, ei)) {
        swap(q);
      }
      if (this.conflicting(q.right, ei)) {
        return false;
      }
      this.ref.set(p.right.low!, q.right.high);
      if (q.right.low !== null) {
        p.right.low = q.right.low;
      }
      if (isEmpty(p.left)) {
        p.left = { ...q.left };
      } else {
        this.ref.set(p.left.low!, q.left.high);
      }
      p.left.low = q.left.low;
    }
    if (!(isEmpty(p.left) && isEmpty(p.right))) {
      this.stack.push(p);
    }
    return true;
  }

  private removeBackEdges(e: Edge): void {
    const u = edgeTail(e);
    const hu = this.height.get(u)!;
    while (this.top() !== null && this.lowest(this.top()!) === hu) {
      this.stack.pop();
    }
    if (this.top() !== null) {
      const p = this.stack.pop()!;
      while (p.left.high !== null && edgeHead(p.left.high) === u) {
        p.left.high = this.ref.get(p.left.high) ?? null;
      }
      if (p.left.high === null && p.left.low !== null) {
        this.ref.set(p.left.low, p.right.low);
        p.left.low = null;
      }
      while (p.right.high !== null && edgeHead(p.right.high) === u) {
        p.right.high = this.ref.get(p.right.high) ?? null;
      }
      if (p.right.high === null && p.right.low !== null) {
        this.ref.set(p.right.low, p.left.low);
        p.right.low = null;
      }
      this.stack.push(p);
    }
    if (this.lowpt.get(e)! < hu) {
      const t = this.top()!;
      const hl = t.left.high;
      const hr = t.right.high;
      if (hl !== null && (hr === null || this.lowpt.get(hl)! > this.lowpt.get(hr)!)) {
        this.ref.set(e, hl);
      } else {
        this.ref.set(e, hr);
      }
    }
  }
}

/**
 * Left-right planarity test: true when the graph can be drawn in the plane with no crossing.
 * Self-loops are ignored; `edges` must hold each pair once. Recursion depth is the DFS depth (at
 * most the number of people in the family).
 */
export function isPlanar(graph: SimpleGraph): boolean {
  return new LeftRight(graph).run();
}
