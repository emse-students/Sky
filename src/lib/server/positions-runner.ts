/**
 * Runs `layoutGraph` on a worker thread (`positions-worker.ts`), one request at a time, and
 * respawns the worker if it dies. In production the worker is the file `bun build` emits next to
 * the server (`build/positions-worker.js`, see the `build` script): the runtime image holds no
 * `src/`. In development and tests it is the TypeScript source itself.
 */
import path from 'path';
import { fileURLToPath } from 'url';
import type { Point } from './positions';
import type { LayoutRequest, LayoutResponse } from './positions-worker';

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<
  number,
  { resolve: (p: Record<string, Point>) => void; reject: (e: Error) => void }
>();

/** Where the worker's code lives for this process. */
function workerPath(): string {
  return process.env.NODE_ENV === 'production'
    ? path.resolve(process.cwd(), 'build', 'positions-worker.js')
    : fileURLToPath(new URL('./positions-worker.ts', import.meta.url));
}

function failAll(reason: Error): void {
  for (const p of pending.values()) p.reject(reason);
  pending.clear();
}

function spawn(): Worker {
  const w = new Worker(workerPath());
  w.onmessage = (event: MessageEvent<LayoutResponse>) => {
    const msg = event.data;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if ('error' in msg) p.reject(new Error(msg.error));
    else p.resolve(msg.positions);
  };
  w.onerror = (event: ErrorEvent) => {
    console.error(`[Positions] Worker crashed: ${event.message}`);
    failAll(new Error(`layout worker crashed: ${event.message}`));
    if (worker === w) worker = null;
    w.terminate();
  };
  return w;
}

/** Lay the graph out off the event loop. Rejects if the layout throws or the worker dies. */
export function layoutOffThread(
  nodeIds: string[],
  edges: [string, string][]
): Promise<Record<string, Point>> {
  worker ??= spawn();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker!.postMessage({ id, nodeIds, edges } satisfies LayoutRequest);
  });
}

/** Stop the worker (tests, shutdown). A later call spawns a fresh one. */
export function stopLayoutWorker(): void {
  failAll(new Error('layout worker stopped'));
  worker?.terminate();
  worker = null;
}
