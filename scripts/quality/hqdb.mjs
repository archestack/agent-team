// The agents' one shared database (the owner 2026-11-27): hq.db next to the quality state folder, SQLite through node:sqlite (Node >= 24,
// no dependency). The coordinator (coordinator.mjs) writes it every tick; every agent reads it through `pnpm hq status` and the
// board digest the gate prints. Tables: jobs (queue.mjs), sources / claims / runs (board.mjs), cursors (here).
// The jsonl files of the quality loop stay the graders' record (lib.mjs); this is the live view across routines.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnv } from 'node:util';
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

const HOUR_MS = 3_600_000;
const UTC_PLUS_SEVEN_MS = 7 * HOUR_MS;
const localTime = (time) => new Date(time + UTC_PLUS_SEVEN_MS).toISOString();

/** An allowance is reserved only after a model-free gate says there is work. All launchers share the same SQLite write lock. */
// Urgent work (tick-lib isUrgent: a severe redo, a failing probe, the owner's own line; the owner 2026-12-09) starts at once: no window, no pacing,
// up to URGENT_EXTRA starts past the cap. It counts in `used` but leaves `lastAt`, so the paced starts keep their spacing.
export const URGENT_EXTRA = 3;
export function dailySessions({ envText = '', nowMs = Date.now(), reserve = false, urgent = false } = {}) {
  if (process.env.TICK_NOW) nowMs = Date.parse(process.env.TICK_NOW.replace(' ', 'T') + ':00+07:00');
  const configured = process.env.HQ_MAX_DAILY_SESSIONS ?? parseEnv(envText).HQ_MAX_DAILY_SESSIONS ?? '10';
  const max = Number(configured);
  if (!/^\d+$/.test(configured) || !Number.isSafeInteger(max)) {
    return { why: 'HQ_MAX_DAILY_SESSIONS must be a non-negative integer' };
  }
  const date = localTime(nowMs).slice(0, 10);
  const start = Date.parse(date + 'T08:00:00+07:00');
  const end = start + 12 * HOUR_MS;
  const key = 'session-starts:' + date;
  const read = () => JSON.parse(existsSync(dbFile()) ? cursor(key) ?? 'null' : 'null') ?? { used: 0, lastAt: 0 };
  const check = ({ used, lastAt }) => {
    let why = null;
    if (max === 0) why = 'automated sessions disabled by HQ_MAX_DAILY_SESSIONS=0';
    else if (urgent) { if (used >= max + URGENT_EXTRA) why = 'daily session limit reached, urgent starts included'; }
    else if (nowMs < start || nowMs >= end) why = 'outside 08:00–20:00 UTC+7';
    else if (used >= max) why = 'daily session limit reached';
    else {
      const next = lastAt + Math.ceil((end - start) / max);
      if (nowMs < next) why = next >= end ? 'next start is tomorrow at 08:00 UTC+7' : 'next start at ' + localTime(next).slice(11, 19) + ' UTC+7';
    }
    return { used, max, why: why ? why + ' (' + used + '/' + max + ' used)' : null };
  };

  if (!reserve) return check(read());
  const database = open();
  database.exec('BEGIN IMMEDIATE');
  try {
    const status = check(read());
    if (!status.why) {
      status.used++;
      cursor(key, JSON.stringify({ used: status.used, lastAt: urgent ? read().lastAt : nowMs }));
    }
    database.exec('COMMIT');
    return status;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
