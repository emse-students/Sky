import { describe, it, expect } from 'vitest';
import { Coalescer } from '#lib/server/coalescer.js';

/** A run whose end the test controls, recording the input it read when it STARTED. */
function harness() {
  let input = 0;
  const starts: number[] = [];
  const ends: Array<(v: number) => void> = [];
  const coalescer = new Coalescer<number>(() => {
    starts.push(input);
    return new Promise<number>((resolve) => ends.push(resolve));
  });
  return {
    coalescer,
    starts,
    ends,
    write: () => {
      input += 1;
    },
  };
}

describe('Coalescer', () => {
  it('starts a run at once when idle', () => {
    const h = harness();
    h.write();
    void h.coalescer.request();
    expect(h.starts).toEqual([1]);
  });

  it('turns a burst of requests during a run into exactly one more run, reading the last write', async () => {
    const h = harness();
    h.write();
    const first = h.coalescer.request();
    const burst = [];
    for (let i = 0; i < 20; i++) {
      h.write();
      burst.push(h.coalescer.request());
    }
    expect(h.starts).toEqual([1]); // nothing started while one is in flight
    h.ends[0](1);
    await first;
    await Promise.resolve();
    expect(h.starts).toEqual([1, 21]); // ONE more run, started after the 20 writes
    h.ends[1](21);
    expect(await Promise.all(burst)).toEqual(Array(20).fill(21));
  });

  it('never settles a caller with a run that started before its request', async () => {
    const h = harness();
    const first = h.coalescer.request();
    h.write();
    const late = h.coalescer.request();
    h.ends[0](0);
    expect(await first).toBe(0);
    await Promise.resolve();
    h.ends[1](1);
    expect(await late).toBe(1);
  });

  it('runs the queued request when the run in flight fails, and is not stuck afterwards', async () => {
    let calls = 0;
    const coalescer = new Coalescer<number>(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(calls);
    });
    const failing = coalescer.request();
    const queued = coalescer.request();
    await expect(failing).rejects.toThrow('boom');
    expect(await queued).toBe(2);
    expect(await coalescer.request()).toBe(3);
  });
});
