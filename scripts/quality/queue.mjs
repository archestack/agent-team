// The job queue and the one usage-limit state of every routine, in hq.db (hqdb.mjs). Before 2026-11-27 each routine had its own
// launchd tick: a slot that could not start (three shifts running, a limit) was simply consumed, and each routine learned about a
// usage limit by starting a session that printed one line. Now:
//   - a job is owed work (a slot, the owner's inbox line, a redo item, finished runs to grade). One queued job per routine: a second
//     reason merges into it (the session gets every reason), so a slot, an inbox line and a redo never become three sessions.
//   - ONE usage-limit state: the first session that ends on the seat's limit message stops every start until the stated reset, and
//     its job goes back to the queue for after it. Nothing is lost to a start that did no work.
// priority: 0 = prod is down or a severe redo, 1 = the owner's words (inbox, answers) and redo items, 2 = slot and QA work, 3 = research.
import { all, cursor, exec, get, open, run } from './hqdb.mjs';
import * as sessions from './sessions.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, routine TEXT NOT NULL, reason TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0, limit_deaths INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, not_before TEXT, started_at TEXT, ended_at TEXT, session TEXT, note TEXT);
CREATE INDEX IF NOT EXISTS jobs_status ON jobs (status, priority, created_at);
`;
let ready = null;
const db = () => { const d = open(); if (ready !== d) { exec(SCHEMA); ready = d; } return d; };
const iso = (ms) => new Date(ms).toISOString();
// Every owed job and every session is also a row in sessions.mjs (status, tasks, conversation); a failure there never blocks the queue.
const mirror = (f) => { try { f(); } catch { /* the jobs table stays the source of truth */ } };
const noteQueued = (id) => mirror(() => { const j = job(id); if (j?.status === 'queued') sessions.queued({ jobId: j.id, routine: j.routine, reason: j.reason, notBefore: j.not_before }); });

/** The shared usage-limit reset (ms) while it is in the future, else 0. Every routine reads this one value. */
export function limitUntil(nowMs = Date.now()) {
  const v = limitState();
  return v?.until && v.until > nowMs ? v.until : 0;
}
/** The whole limit record ({ until, at, routine, text }) or null. */
export function limitState() {
  db();
  try { return JSON.parse(cursor('usage-limit') ?? 'null'); } catch { return null; }
}
/** A session ended on a usage limit: every routine waits for `until`. A later reset wins; an earlier one never shortens it. */
export function noteLimit(until, meta = {}) {
  const cur = limitState();
  if (cur?.until && cur.until >= until) return false;
  cursor('usage-limit', JSON.stringify({ until, at: new Date().toISOString(), ...meta }));
  return true;
}

// One theme per session (the owner 2026-11-29: a job of two unrelated redo items ran 170 min; 500k-1M tokens a session is too much). A work
// reason carries its area (`redo R-1 @studio`); it joins a queued job only with work of the same area, at most JOB_ITEMS of them.
// Reasons with no area (a slot, qa) join any job: they say when, not what.
export const JOB_ITEMS = 2;
export const areaOf = (reason) => /\s@([a-z]+)\b/.exec(String(reason ?? ''))?.[1] ?? null;
/** Pure: may every part of `reason` join a queued job whose reason is `jobReason`? */
export function joins(jobReason, reason) {
  let have = String(jobReason).split(' + ');
  for (const r of String(reason).split(' + ')) {
    const a = areaOf(r); const work = have.filter(areaOf);
    if (a && !have.includes(r) && work.length && (work.length >= JOB_ITEMS || work.some((w) => areaOf(w) !== a))) return false;
    have = [...have, r];
  }
  return true;
}

/** Owe a run of `routine`. A reason merges into the first queued job of the routine it joins (reasons joined, the higher priority wins), else a new job. */
export function enqueue({ routine, reason, priority = 2, notBefore = 0 }, nowMs = Date.now()) {
  db();
  const q = all(`SELECT * FROM jobs WHERE routine = ? AND status = 'queued' ORDER BY id`, routine).find((j) => joins(j.reason, reason));
  if (q) {
    const merged = q.reason.split(' + ').includes(reason) ? q.reason : `${q.reason} + ${reason}`;
    const nb = Math.max(q.not_before ? Date.parse(q.not_before) : 0, notBefore);
    run(`UPDATE jobs SET reason = ?, priority = ?, not_before = ? WHERE id = ?`, merged, Math.min(q.priority, priority), nb ? iso(nb) : null, q.id);
    noteQueued(q.id);
    return q.id;
  }
  const id = Number(run(`INSERT INTO jobs (routine, reason, priority, created_at, not_before) VALUES (?, ?, ?, ?, ?)`, routine, reason, priority, iso(nowMs), notBefore ? iso(notBefore) : null).lastInsertRowid);
  noteQueued(id);
  return id;
}

/** Every job that may start now, highest priority first, oldest first (the coordinator's order). */
export function dueJobs(nowMs = Date.now()) {
  db();
  return all(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority, created_at, id`).filter((j) => !(j.not_before && Date.parse(j.not_before) > nowMs));
}
export const jobs = (status) => (db(), status ? all(`SELECT * FROM jobs WHERE status = ? ORDER BY id`, status) : all(`SELECT * FROM jobs ORDER BY id`));
export const job = (id) => (db(), get(`SELECT * FROM jobs WHERE id = ?`, id) ?? null);

/** A session starts for the job. */
export function begin(id, session, nowMs = Date.now()) {
  db();
  run(`UPDATE jobs SET status = 'running', attempts = attempts + 1, started_at = ?, session = ? WHERE id = ?`, iso(nowMs), session, id);
  mirror(() => { const j = job(id); if (session) sessions.started({ id: session, routine: j.routine, reason: j.reason, jobId: id, startedAt: iso(nowMs) }); });
}

/**
 * The job's session ended, or its no-model gate said there is no work. `limitUntil` set = it ended on a usage limit: back to the
 * queue until the reset, however often that happens. Otherwise it is done and `result` is kept as its note
 * ('done', 'killed', 'idle: <gate line>').
 */
export function finish(id, { limitUntil: until = 0, result = null } = {}, nowMs = Date.now()) {
  db();
  const session = job(id)?.session;
  if (session) mirror(() => sessions.ended(session, { note: result, limit: Boolean(until) }));
  else if (!until) mirror(() => { run('DELETE FROM sessions WHERE id = ?', `job-${id}`); run('DELETE FROM session_tasks WHERE session_id = ?', `job-${id}`); }); // an idle gate answer opened no session
  if (until) {
    run(`UPDATE jobs SET status = 'queued', not_before = ?, limit_deaths = limit_deaths + 1, ended_at = ?, session = NULL, note = ? WHERE id = ?`, iso(until), iso(nowMs), `usage limit, retry after ${iso(until)}`, id);
    // A second job may have been queued for the routine while this one ran: fold it in, one owed run per routine.
    const me = job(id);
    for (const o of all(`SELECT * FROM jobs WHERE routine = ? AND status = 'queued' AND id != ?`, me.routine, id)) {
      if (!joins(job(id).reason, o.reason)) continue; // another theme stays its own job
      run(`UPDATE jobs SET status = 'merged', note = ? WHERE id = ?`, `merged into #${id}`, o.id);
      const cur = job(id); const merged = cur.reason.split(' + ').includes(o.reason) ? cur.reason : `${cur.reason} + ${o.reason}`;
      run(`UPDATE jobs SET reason = ?, priority = ? WHERE id = ?`, merged, Math.min(cur.priority, o.priority), id);
      mirror(() => { run('DELETE FROM sessions WHERE id = ?', `job-${o.id}`); run('DELETE FROM session_tasks WHERE session_id = ?', `job-${o.id}`); });
    }
    noteQueued(id);
    return 'queued';
  }
  run(`UPDATE jobs SET status = 'done', ended_at = ?, note = ? WHERE id = ?`, iso(nowMs), result, id);
  return 'done';
}
/** The job could not start for a passing reason (the gate's slots are full): it stays owed and is tried again from `untilMs`. */
export function defer(id, untilMs, why) {
  db();
  run(`UPDATE jobs SET not_before = ?, note = ? WHERE id = ? AND status = 'queued'`, iso(untilMs), why, id);
  noteQueued(id);
}
/** Keep the table small: finished jobs older than `days` go. */
export const prune = (days = 14, nowMs = Date.now()) => (db(), run(`DELETE FROM jobs WHERE status IN ('done', 'merged') AND ended_at < ?`, iso(nowMs - days * 864e5)).changes);
