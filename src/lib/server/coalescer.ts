/**
 * Single-flight, latest-wins job runner: the shape every "recompute the whole thing after a write"
 * job needs. At most one run is in flight; a request that arrives meanwhile does not start a
 * second one, it joins the NEXT run, which starts when the current one ends and which reads its
 * input at that moment - so a burst of N writes costs the run in flight plus ONE more, and the
 * last run always sees the last write. No timer anywhere: ordering is the only mechanism.
 *
 * A caller's promise settles with the first run that STARTED after its request, so it never
 * resolves on a result computed from older data.
 */
export class Coalescer<T> {
  private running: Promise<T> | null = null;
  private next: Promise<T> | null = null;

  /** @param run One full run; called with nothing, it must read its input itself. */
  constructor(private readonly run: () => Promise<T>) {}

  /** Ask for a run that sees every write made before this call. */
  request(): Promise<T> {
    if (!this.running) {
      return this.start();
    }
    if (!this.next) {
      // Chained on the end of the current run, however it ends: a failed run must not strand
      // the requests that queued behind it.
      const settle = () => this.start();
      this.next = this.running.then(settle, settle);
    }
    return this.next;
  }

  /**
   * Resolves once nothing is running or queued, WITHOUT asking for a run. For tests and shutdown:
   * a caller that wants fresh results uses `request`.
   */
  async idle(): Promise<void> {
    while (this.running || this.next) {
      await (this.next ?? this.running)?.catch(() => undefined);
    }
  }

  private start(): Promise<T> {
    this.next = null;
    const current = this.run();
    this.running = current;
    const clear = () => {
      if (this.running === current) this.running = null;
    };
    current.then(clear, clear);
    return current;
  }
}
