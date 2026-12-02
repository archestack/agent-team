// The agents' one shared database (the owner 2026-11-27): hq.db next to the quality state folder, SQLite through node:sqlite (Node >= 24,
// no dependency). The coordinator (coordinator.mjs) writes it every tick; every agent reads it through `pnpm hq status` and the
// board digest the gate prints. Tables: jobs (queue.mjs), sources / claims / runs (board.mjs), cursors (here).
// The jsonl files of the quality loop stay the graders' record (lib.mjs); this is the live view across routines.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { STATE } from './lib.mjs';

export const dbFile = () => process.env.HQ_DB ?? join(STATE, '..', 'hq.db');
let db = null;
let opened = '';

/** Open (once per process) the database; `file` switches to another one (the selftest's throwaway copies). */
export function open(file = dbFile()) {
  if (db && opened === file) return db;
  if (db) db.close();
  mkdirSync(dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  // busy_timeout before anything that takes a lock: a gate call and the coordinator may open the file in the same second
  db.exec('PRAGMA busy_timeout = 8000; PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS cursors (name TEXT PRIMARY KEY, value TEXT, at TEXT);');
  opened = file;
  return db;
}
export const get = (sql, ...a) => open().prepare(sql).get(...a);
export const all = (sql, ...a) => open().prepare(sql).all(...a);
export const run = (sql, ...a) => open().prepare(sql).run(...a);
export const exec = (sql) => open().exec(sql);

/** cursor(name) reads a small named value, cursor(name, value) writes it (null deletes). */
export function cursor(name, value) {
  if (value === undefined) return get('SELECT value FROM cursors WHERE name = ?', name)?.value ?? null;
  if (value === null) { run('DELETE FROM cursors WHERE name = ?', name); return null; }
  run('INSERT INTO cursors (name, value, at) VALUES (?1, ?2, ?3) ON CONFLICT (name) DO UPDATE SET value = ?2, at = ?3', name, String(value), new Date().toISOString());
  return String(value);
}
/** True the first time `key` is seen (and marks it): an event becomes a job once, not on every tick. */
/** Puts every key under `prefix` back on offer (the owner 2026-11-29: a killed or lost job must not use up its work's key). -> how many. */
export function forget(prefix) {
  return run(`DELETE FROM cursors WHERE substr(name, 1, ?) = ?`, `seen:${prefix}`.length, `seen:${prefix}`).changes;
}
export function firstTime(key) {
  return run('INSERT OR IGNORE INTO cursors (name, value, at) VALUES (?, ?, ?)', `seen:${key}`, '1', new Date().toISOString()).changes > 0;
}
