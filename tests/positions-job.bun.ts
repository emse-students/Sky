/**
 * The positions recompute on a REAL database in a throwaway folder: it runs on a worker thread (the
 * event loop keeps turning while it works), a burst of writes costs one more run and not N, the last
 * run sees the last write, and `positions.json` is replaced whole. Run by `bun test` (`bun run test:db`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');

const realRoot = process.cwd();
let root: string;
let database: Db;
let runner: typeof import('#lib/server/positions-runner.js');

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-positions-job-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  runner = await import('#lib/server/positions-runner.js');
});

afterAll(() => {
  runner.stopLayoutWorker();
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[positions-job test] temporary folder not removed:', (e as Error).message);
  }
});

function addPerson(id: string) {
  database
    .getDatabase()
    .prepare('INSERT INTO people (id, first_name, last_name, level) VALUES (?,?,?,2024)')
    .run(id, id, id);
}

describe('recalculatePositions', () => {
  it('runs off the event loop, coalesces a burst, and the last run sees the last write', async () => {
    // One family big enough for the layout to take a visible moment.
    for (let i = 0; i < 160; i++) addPerson(`p${String(i).padStart(3, '0')}`);
    const link = database
      .getDatabase()
      .prepare("INSERT INTO relationships (source_id, target_id, type) VALUES (?,?,'parrainage')");
    for (let i = 1; i < 160; i++) {
      link.run(
        `p${String(Math.floor((i - 1) / 2)).padStart(3, '0')}`,
        `p${String(i).padStart(3, '0')}`
      );
    }

    const computing: string[] = [];
    const realDebug = console.debug;
    console.debug = (...args: unknown[]) => {
      const line = String(args[0]);
      if (line.includes('Computing layout')) computing.push(line);
    };
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 1);
    try {
      const first = database.recalculatePositions();
      const burst: Promise<unknown>[] = [];
      for (let i = 0; i < 10; i++) {
        addPerson(`late${i}`);
        burst.push(database.recalculatePositions());
      }
      await Promise.all([first, ...burst]);
    } finally {
      clearInterval(timer);
      console.debug = realDebug;
    }

    expect(ticks).toBeGreaterThan(0); // the loop turned while the worker computed
    expect(computing.length).toBe(2); // the run in flight + ONE for the whole burst
    const written = JSON.parse(
      fs.readFileSync(path.join(root, 'database', 'positions.json'), 'utf8')
    );
    for (let i = 0; i < 10; i++) expect(written[`late${i}`]).toBeDefined(); // the last write is in
    expect(fs.existsSync(path.join(root, 'database', 'positions.json.tmp'))).toBe(false);
    expect(database.getPositionsStatus()?.ok).toBe(true);
  });
});

describe('a worker that dies', () => {
  it('rejects the run in flight, and the next request runs on a respawned worker', async () => {
    const ids = Array.from({ length: 400 }, (_, i) => `w${String(i).padStart(3, '0')}`);
    const edges = ids.slice(1).map((id, i) => [ids[Math.floor(i / 2)], id] as [string, string]);
    const lost: string[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => lost.push(String(args[0]));
    try {
      const doomed = runner.layoutOffThread(ids, edges);
      const first = runner.currentLayoutWorker()!;
      first.terminate(); // dies with no error event, mid-run
      await expect(doomed).rejects.toThrow('layout worker lost');
      expect(lost.some((l) => l.includes('Layout worker lost'))).toBe(true);
      expect(runner.currentLayoutWorker()).toBeNull();
    } finally {
      console.error = realError;
    }
    const again = await runner.layoutOffThread(['x', 'y'], [['x', 'y']]);
    expect(Object.keys(again).sort()).toEqual(['x', 'y']);
    expect(runner.currentLayoutWorker()).not.toBeNull();
  });
});
