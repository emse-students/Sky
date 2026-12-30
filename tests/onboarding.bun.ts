/**
 * The first-login wizard's endpoint on a real database (same harness as merge-log.bun.ts): state is
 * per account, shown once across devices, and only moves forward.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Db = typeof import('#lib/server/database.js');
type Handler = (event: RequestEvent) => Promise<Response> | Response;

const realRoot = process.cwd();
let root: string;
let database: Db;
let get: Handler;
let post: Handler;

function event(userId: string | null, body?: unknown): RequestEvent {
  return {
    request: new Request('http://sky.test/api/onboarding', {
      method: body === undefined ? 'GET' : 'POST',
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    locals: { user: userId ? { id: userId, role: 'user' } : null },
  } as unknown as RequestEvent;
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-onboarding-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(realRoot, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  database = await import('#lib/server/database.js');
  const route = await import('../src/routes/api/onboarding/+server');
  get = route.GET as unknown as Handler;
  post = route.POST as unknown as Handler;
});

afterAll(() => {
  database.closeDatabase();
  process.chdir(realRoot);
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.warn('[onboarding test] temporary folder not removed:', (e as Error).message);
  }
});

beforeEach(() => {
  const db = database.getDatabase();
  db.exec('DELETE FROM onboarding; DELETE FROM people;');
  const person = db.prepare(
    "INSERT INTO people (id, first_name, last_name, role) VALUES (?, 'Camille', 'PERRIN', 'user')"
  );
  person.run('a');
  person.run('b');
});

describe('GET /api/onboarding', () => {
  it('answers 401 without a session', async () => {
    expect((await get(event(null))).status).toBe(401);
  });

  it('opens by itself for a person with no row, and shows no reminder yet', async () => {
    const body = await (await get(event('a'))).json();
    expect(body).toEqual({
      opened: false,
      godparentSeen: false,
      tour: 'pending',
      autoOpen: true,
      reminder: false,
    });
  });
});

describe('who gets the wizard by itself', () => {
  it('skips an account that already has a godparent or a godchild link, never a new one', async () => {
    const db = database.getDatabase();
    db.prepare("INSERT INTO people (id, first_name, last_name) VALUES ('c', 'Ana', 'ROY')").run();
    db.prepare("INSERT INTO relationships (source_id, target_id) VALUES ('c', 'a')").run();
    expect((await (await get(event('a'))).json()).autoOpen).toBe(false);
    expect((await (await get(event('c'))).json()).autoOpen).toBe(false);
    expect((await (await get(event('b'))).json()).autoOpen).toBe(true);
    // No reminder either: it needs the wizard to have been opened.
    expect((await (await get(event('a'))).json()).reminder).toBe(false);
    db.exec('DELETE FROM relationships');
  });
});

describe('the table definition', () => {
  it('is the same statement in schema.sql and in getDatabase()', async () => {
    const { ONBOARDING_DDL } = await import('#lib/server/onboarding-schema.js');
    const norm = (t: string) => t.replace(/\s+/g, '').replace(/;$/, '');
    const schema = fs.readFileSync(path.join(realRoot, 'database', 'schema.sql'), 'utf-8');
    const found = schema.match(/CREATE TABLE IF NOT EXISTS onboarding \([\s\S]*?\);/);
    expect(found).not.toBeNull();
    expect(norm(found![0])).toBe(norm(ONBOARDING_DDL));
  });
});

describe('POST /api/onboarding', () => {
  it('stores the state per account, so a second device reads what the first wrote', async () => {
    await post(event('a', { event: 'opened' }));
    const other = await (await get(event('a'))).json();
    expect(other.autoOpen).toBe(false);
    expect(other.reminder).toBe(true);
    expect((await (await get(event('b'))).json()).autoOpen).toBe(true);
  });

  it('lifts the reminder once the godparent step is seen and the tour is over', async () => {
    await post(event('a', { event: 'godparent_seen' }));
    expect((await (await get(event('a'))).json()).reminder).toBe(true);
    const done = await (await post(event('a', { event: 'tour_dismissed' }))).json();
    expect(done.reminder).toBe(false);
    expect(done.tour).toBe('dismissed');
  });

  it('never moves a completed tour back', async () => {
    await post(event('a', { event: 'tour_completed' }));
    const after = await (await post(event('a', { event: 'tour_dismissed' }))).json();
    expect(after.tour).toBe('completed');
  });

  it('refuses an unknown event, a missing body and a missing session', async () => {
    expect((await post(event('a', { event: 'reset' }))).status).toBe(400);
    expect((await post(event('a', {}))).status).toBe(400);
    expect((await post(event(null, { event: 'opened' }))).status).toBe(401);
    const rows = database.getDatabase().prepare('SELECT COUNT(*) AS n FROM onboarding').get() as {
      n: number;
    };
    expect(rows.n).toBe(0);
  });

  it('drops the row with its person', async () => {
    await post(event('a', { event: 'opened' }));
    database.getDatabase().prepare('DELETE FROM people WHERE id = ?').run('a');
    const rows = database.getDatabase().prepare('SELECT COUNT(*) AS n FROM onboarding').get() as {
      n: number;
    };
    expect(rows.n).toBe(0);
  });
});
