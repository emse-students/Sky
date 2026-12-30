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

/**
 * Fail every run in flight and forget `w`, so the next request spawns a fresh worker. Reached from
 * every way a worker can end: an error event, a close/exit with no error (OOM kill, `process.exit`),
 * a message that cannot be deserialised. Logged at error: a run lost this way is never silent.
 */
function retire(w: Worker, why: string): void {
  console.error(
    `[Positions] Layout worker lost (${why}); ${pending.size} run(s) failed, respawning on next request`
  );
  if (worker === w) worker = null;
  failAll(new Error(`layout worker lost: ${why}`));
  try {
    w.terminate();
  } catch (e) {
    console.error('[Positions] terminating the lost worker failed:', e);
  }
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
  w.onerror = (event: ErrorEvent) => retire(w, `error: ${event.message}`);
  w.onmessageerror = () => retire(w, 'unreadable message');
  // Bun's worker emits `close` when the thread ends for any reason; after `stopLayoutWorker` the
  // worker is already forgotten (`worker !== w`) and `pending` is empty, so this is a no-op then.
  w.addEventListener('close', () => {
    if (worker === w) retire(w, 'exited');
  });
  return w;
}

/** Lay the graph out off the event loop. Rejects if the layout throws or the worker dies. */
export function layoutOffThread(
  nodeIds: string[],
  edges: [string, string][]
): Promise<Record<string, Point>> {
  worker ??= spawn();
  const w = worker;
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      w.postMessage({ id, nodeIds, edges } satisfies LayoutRequest);
    } catch (e) {
      pending.delete(id);
      retire(w, `postMessage failed: ${e instanceof Error ? e.message : String(e)}`);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

/** The live worker, or null. Exposed so a test can kill it mid-run. */
export function currentLayoutWorker(): Worker | null {
  return worker;
}

/** Stop the worker (tests, shutdown). A later call spawns a fresh one. */
export function stopLayoutWorker(): void {
  const w = worker;
  worker = null;
  failAll(new Error('layout worker stopped'));
  w?.terminate();
}
