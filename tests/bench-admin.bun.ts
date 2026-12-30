/**
 * Administration list cost on a synthetic roster (no real data), old whole-table read vs one keyset
 * page. Run: `BENCH_PEOPLE=20000 bun test ./scripts/bench-admin.ts` from the repo root (bun test, because that is
 * how the server modules resolve their generated Paraglide messages here).
 */
import { it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const total = Number(process.env.BENCH_PEOPLE ?? 20000);
it('bench', async () => {
  const real = process.cwd();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sky-bench-admin-'));
  fs.mkdirSync(path.join(root, 'database'));
  fs.copyFileSync(
    path.join(real, 'database', 'schema.sql'),
    path.join(root, 'database', 'schema.sql')
  );
  process.chdir(root);
  const database = await import('#lib/server/database.js');
  const db = database.getDatabase();
  const insert = db.prepare(
    'INSERT INTO people (id, first_name, last_name, level) VALUES (?,?,?,?)'
  );
  db.transaction(() => {
    for (let i = 0; i < total; i++)
      insert.run(`p${i}`, `Prenom${i % 997}`, `NOM${(i * 7919) % 3001}`, 2000 + (i % 25));
  })();
  const time = (label: string, f: () => unknown) => {
    f();
    const t = performance.now();
    const out = f();
    console.log(
      `${label}: ${(performance.now() - t).toFixed(1)} ms, ${(JSON.stringify(out).length / 1024).toFixed(0)} KiB`
    );
  };
  console.log(`${total} people`);
  time('old  GET whole list', () =>
    db
      .prepare(
        'SELECT id, first_name, last_name, level, role, auth_sub, formation FROM people ORDER BY last_name, first_name'
      )
      .all()
  );
  time('new  page 1 (100)', () => database.listPeopleAdmin({}));
  const mid = database.listPeopleAdmin({ limit: 500 }).nextCursor;
  time('new  deep page (cursor)', () => database.listPeopleAdmin({ after: mid }));
  time('new  search "nom12" first page', () => database.listPeopleAdmin({ search: 'nom12' }));
  time('new  dashboard counts', () => database.getAdminCounts());
  database.closeDatabase();
  process.chdir(real);
  fs.rmSync(root, { recursive: true, force: true });
}, 120000);
