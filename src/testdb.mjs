/**
 * Test helpers: every migration in migrations/, in order, loaded into an
 * in-memory SQLite, behind a small D1 shim. Reading the directory rather than
 * a list means a new migration is tested the day it is written.
 *
 * Not loaded by the Worker. Node 22: run with --experimental-sqlite.
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function freshDb() {
  const db = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  return db;
}

// D1 and node:sqlite differ just enough to be annoying: .all() wraps rows in
// { results }, .run() reports meta.last_row_id, and binding is a separate call.
export function d1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      const make = (args) => ({
        first: async () => { const r = stmt.get(...args); return r === undefined ? null : { ...r }; },
        all: async () => ({ results: stmt.all(...args).map((r) => ({ ...r })) }),
        run: async () => { const r = stmt.run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; },
        bind: (...a) => make(a),
      });
      return make([]);
    },
  };
}
