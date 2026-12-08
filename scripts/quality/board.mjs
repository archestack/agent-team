// The agents' shared board in hq.db (the owner 2026-11-27: one coordinator that knows what is done, what is stuck and which channel lags,
// and agents that see each other's status so two never work the same thing). Next to the job queue (queue.mjs):
//   - sources: one row per channel the agents' context comes from (git, github, runners, site, refresh, board): last good read,
//     last error, fails in a row. Before this a failed read was a log line (2026-11-26: the runner box was off for hours and shifts
//     found out by their PRs waiting) and every agent kept reading old context as if it were current.
//   - claims: the gate's claim folders (agent-team-gate.sh claim, the atomic lock that keeps two shifts off one item) mirrored
//     every tick, with the running slots, so `hq status`, the gate digest and the board site show one picture.
//   - runs: runs.jsonl mirrored, so "what did each agent last do" is one query, and a finished builder run is handed to QA once.
// findings() is the coordinator's own to-do list; digest() is the few lines every agent reads when its session opens.
/* global Buffer */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { LOCKS, p } from './lib.mjs';
import { all, cursor, exec, open, run } from './hqdb.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  name TEXT PRIMARY KEY, last_ok TEXT, last_try TEXT, last_error TEXT, fails INTEGER NOT NULL DEFAULT 0,
  failing_since TEXT, alerted_at TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS claims (
  key TEXT PRIMARY KEY, owner TEXT NOT NULL, what TEXT, at TEXT NOT NULL, expires TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs (
  at TEXT NOT NULL, run_id TEXT NOT NULL, agent TEXT NOT NULL, who TEXT, item TEXT, did TEXT, result TEXT, link TEXT,
  PRIMARY KEY (run_id, at));
CREATE INDEX IF NOT EXISTS runs_agent ON runs (agent, at);
`;
let ready = null;
const db = () => { const d = open(); if (ready !== d) { exec(SCHEMA); ready = d; } return d; };
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60e3;

// How old a channel's last good read may be before agents are told their context from it lags. git / github / runners are read
// by the coordinator itself; site is the no-model health probe (every 15 min); refresh is the twice-daily data and site publish
// (01:30 and 13:30 UTC); board is the push of this board to ops.archestack.com.
export const MAX_AGE_MIN = { git: 20, github: 30, runners: 30, site: 45, refresh: 14 * 60, board: 30 };
export const WHAT = {
  git: 'origin/main as this Mac sees it: the inbox, the owner’s answers, TASKS.md, merged work',
  github: 'the GitHub API: PRs, checks, issues, the run-log issue',
  runners: 'the self-hosted Actions runners: every PR waits on them',
  site: 'the health probe of archestack.com and the ops board',
  refresh: 'the twice-daily refresh that publishes the lists and the site',
  board: 'the push of this board to ops.archestack.com',
};
export const ALERT_AFTER_MIN = 30; // failing this long = one notification per incident

/** One read attempt of `name` -> its row. `at` is when the read happened (the probe's own time for a mirrored source). */
export function note(name, { ok, error = null, detail = null, skipped = false, at = null } = {}, nowMs = Date.now()) {
  db();
  if (skipped) return;
  const now = at ?? iso(nowMs);
  if (ok) {
    run(`INSERT INTO sources (name, last_ok, last_try, fails, detail) VALUES (?1, ?2, ?2, 0, ?3)
      ON CONFLICT (name) DO UPDATE SET last_ok = ?2, last_try = ?2, fails = 0, last_error = NULL, failing_since = NULL, alerted_at = NULL, detail = ?3`, name, now, detail);
  } else {
    run(`INSERT INTO sources (name, last_try, last_error, fails, failing_since) VALUES (?1, ?2, ?3, 1, ?2)
      ON CONFLICT (name) DO UPDATE SET last_try = ?2, last_error = ?3, fails = fails + 1, failing_since = COALESCE(failing_since, ?2)`, name, now, String(error ?? 'failed').slice(0, 300));
  }
}

/** Run a read and record how it went; the read's own result or error passes through unchanged. */
export async function tracked(name, fn) {
  try {
    const r = await fn();
    try { note(name, r?.skipped ? { skipped: true } : { ok: true, detail: r && typeof r === 'object' ? JSON.stringify(r).slice(0, 200) : null }); } catch { /* the board never breaks a read */ }
    return r;
  } catch (err) {
    try { note(name, { ok: false, error: err.message }); } catch { /* same */ }
    throw err;
  }
}

/** Pure: a source row -> 'ok' | 'failing' | 'stale' | 'never'. */
export function stateOf(s, nowMs = Date.now()) {
  if (s.fails > 0) return 'failing';
  if (!s.last_ok) return 'never';
  const max = MAX_AGE_MIN[s.name];
  return max && nowMs - Date.parse(s.last_ok) > max * MIN ? 'stale' : 'ok';
}
/** Every source with its state and the age of its last good read in minutes. */
export function sourceHealth(nowMs = Date.now()) {
  db();
  return all('SELECT * FROM sources ORDER BY name').map((s) => ({ ...s, state: stateOf(s, nowMs), ageMin: s.last_ok ? Math.round((nowMs - Date.parse(s.last_ok)) / MIN) : null }));
}
/** Sources failing for ALERT_AFTER_MIN with no alert yet; marks them alerted (one notification per incident). */
export function newlyDown(nowMs = Date.now()) {
  db();
  const down = all('SELECT * FROM sources WHERE fails > 0 AND alerted_at IS NULL AND failing_since IS NOT NULL').filter((s) => nowMs - Date.parse(s.failing_since) >= ALERT_AFTER_MIN * MIN);
  for (const s of down) run('UPDATE sources SET alerted_at = ? WHERE name = ?', iso(nowMs), s.name);
  return down;
}

// ---- claims: the gate's lock folders are the truth (mkdir is the atomic step); this is their mirror ----
export const CLAIM_STALE_MIN = 360; // agent-team-gate.sh CLAIM_STALE_MIN
export const SLOT_STALE_MIN = 180; // agent-team-gate.sh SLOT_STALE_MIN
/** Pure-ish: the live claims and running slots in the gate's lock folder `dir`. */
export function readLocks(dir = LOCKS, nowMs = Date.now()) {
  const claims = []; const slots = [];
  let names;
  try { names = readdirSync(dir); } catch { return { claims, slots }; }
  for (const n of names) {
    let st; try { st = statSync(join(dir, n)); } catch { continue; }
    if (!st.isDirectory()) continue;
    const read = (f) => { try { return readFileSync(join(dir, n, f), 'utf8').trim(); } catch { return ''; } };
    const ageMin = (nowMs - st.mtimeMs) / MIN;
    if (n.startsWith('claim-') && ageMin < CLAIM_STALE_MIN) {
      const slot = read('slot');
      claims.push({ key: n.slice(6), owner: slot ? `shift-${slot}` : 'a session outside the slots', what: read('note').replace(/^\d\d:\d\d ?/, '') || null, at: iso(st.mtimeMs), expires: iso(st.mtimeMs + CLAIM_STALE_MIN * MIN) });
    } else if (n.startsWith('slot-') && ageMin < SLOT_STALE_MIN) slots.push({ slot: n.slice(5), run_id: read('run_id') || null, since: iso(st.mtimeMs) });
  }
  return { claims: claims.sort((a, b) => (a.at < b.at ? -1 : 1)), slots };
}
/** Replace the claims table with the lock folder's state; returns the live claims. */
export function mirrorClaims(dir = LOCKS, nowMs = Date.now()) {
  db();
  const { claims, slots } = readLocks(dir, nowMs);
  exec('BEGIN');
  try {
    run('DELETE FROM claims');
    for (const c of claims) run('INSERT OR REPLACE INTO claims (key, owner, what, at, expires) VALUES (?, ?, ?, ?, ?)', c.key, c.owner, c.what, c.at, c.expires);
    exec('COMMIT');
  } catch (e) { exec('ROLLBACK'); throw e; }
  cursor('slots', JSON.stringify(slots));
  return claims;
}
export const claims = () => (db(), all('SELECT * FROM claims ORDER BY at'));

// ---- runs mirror ----
/** Which agent wrote a run line: the supervisor and the scout by their routine, a Studio run by its `who`, every other line a shift. */
export function agentOf(r) {
  if (r.routine === 'supervisor') return 'archestack-supervisor';
  if (r.routine === 'scout' || /^scout\b/i.test(r.who ?? '')) return 'archestack-scout';
  if (r.routine === 'studio' || /^studio\b/i.test(r.who ?? '')) return 'archestack-studio';
  if (r.routine === 'lead') return 'archestack-lead';
  return 'archestack-autopilot-20m';
}
/** Bring new runs.jsonl lines into the runs table (byte offset in a cursor; a rotated, shorter file is read again). Returns the new rows. */
export function importRunRows(file = p('runs.jsonl')) {
  db();
  if (!existsSync(file)) { if (cursor('runs:offset') === null) cursor('runs:offset', 0); return []; } // no file, no history
  const size = statSync(file).size;
  const first = cursor('runs:offset') === null;
  let off = Number(cursor('runs:offset') ?? 0);
  if (off > size) off = 0;
  if (off === size) return [];
  const text = readFileSync(file).subarray(off).toString('utf8');
  const end = text.lastIndexOf('\n') + 1; // a half-written last line waits for the next tick
  const fresh = [];
  for (const l of text.slice(0, end).split('\n')) {
    let r; try { r = JSON.parse(l); } catch { continue; }
    if (!r?.at || !r.run_id) continue;
    const row = { at: r.at, run_id: r.run_id, agent: agentOf(r), who: r.who ?? null, item: String(r.item ?? '').slice(0, 160), did: String(r.did ?? '').slice(0, 300), result: r.result ?? null, link: r.links?.[0] ?? null };
    if (run(`INSERT OR IGNORE INTO runs (at, run_id, agent, who, item, did, result, link) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, row.at, row.run_id, row.agent, row.who, row.item, row.did, row.result, row.link).changes) fresh.push(row);
  }
  cursor('runs:offset', off + Buffer.byteLength(text.slice(0, end)));
  run('DELETE FROM runs WHERE at < ?', iso(Date.now() - 35 * 864e5));
  // The first import reads history: those runs were graded long ago, so nothing of it is handed to QA again.
  return first ? [] : fresh;
}
/** The latest run of each agent, and how many runs it wrote in the last 24 h. */
export function lastRuns(nowMs = Date.now()) {
  db();
  return all(`SELECT r.*, (SELECT COUNT(*) FROM runs x WHERE x.agent = r.agent AND x.at > ?1) AS day FROM runs r
    WHERE r.at = (SELECT MAX(at) FROM runs y WHERE y.agent = r.agent) GROUP BY r.agent ORDER BY r.agent`, iso(nowMs - 864e5));
}

// ---- what the coordinator knows is wrong ----
export const STARVED_HOURS = 6; // a queued job this old is named, with what holds it
export const FAILED_IN_ROW = 2;
export const TINY_MIN = 4; export const TINY_COUNT = 4; export const TINY_WINDOW = 10; // short sessions of one routine
export const BEAT_STALE_MS = 3 * MIN; // the coordinator ticks every 30 s

/**
 * Pure: the board -> findings [{ kind, key, text }], worst first. kinds: COORDINATOR (the loop is not ticking: nothing starts),
 * SOURCE (a channel failing or lagging: the context agents read is old), LIMIT (the seat's usage limit: nothing starts),
 * FAILING (a routine's sessions keep being killed), STARVED (owed work that never starts), TINY (a routine whose sessions are
 * mostly a few minutes long: the start costs more than the work, EXPECTATIONS E13).
 */
export function findings({ sources = [], queued = [], deferred = {}, limitUntil = 0, finished = [], beat = null }, nowMs = Date.now()) {
  const out = [];
  if (beat !== null && nowMs - beat > BEAT_STALE_MS) out.push({ kind: 'COORDINATOR', key: 'beat', text: `the coordinator last ticked ${Math.round((nowMs - beat) / MIN)} min ago: nothing is planned or started (launchctl print gui/$(id -u)/com.archestack.coordinator; log in the tick state folder, coordinator.log)` });
  for (const s of sources) {
    if (s.state === 'failing') out.push({ kind: 'SOURCE', key: s.name, text: `${s.name} failing ${s.fails}x since ${s.failing_since}: ${s.last_error}; ${s.ageMin === null ? 'never read' : `last good ${s.ageMin} min ago`} (${WHAT[s.name] ?? s.name})` });
    else if (s.state === 'stale') out.push({ kind: 'SOURCE', key: s.name, text: `${s.name} last read ${s.ageMin} min ago (max ${MAX_AGE_MIN[s.name]}): nothing is reading it (${WHAT[s.name] ?? s.name})` });
  }
  if (limitUntil > nowMs) out.push({ kind: 'LIMIT', key: 'usage-limit', text: `usage limit until ${iso(limitUntil)}: no routine starts, owed jobs wait in the queue` });
  const by = {};
  for (const j of finished) (by[j.routine] ??= []).push(j);
  for (const [routine, js] of Object.entries(by)) {
    let killed = 0; for (const j of [...js].reverse()) { if (j.note === 'killed') killed++; else break; }
    if (killed >= FAILED_IN_ROW) out.push({ kind: 'FAILING', key: routine, text: `${routine}: its last ${killed} sessions were killed at the timeout; read their logs in the tick state folder` });
  }
  for (const j of queued) {
    const h = (nowMs - Date.parse(j.created_at)) / 36e5;
    if (h >= STARVED_HOURS) out.push({ kind: 'STARVED', key: `job#${j.id}`, text: `job #${j.id} ${j.routine} (priority ${j.priority}) owed for ${Math.round(h)} h: ${deferred[j.id] ?? j.note ?? 'not started'}` });
  }
  // A session pays its start (prompt, procedure, rules) before any work: many short ones for one routine mean its work should be batched.
  for (const [routine, js] of Object.entries(by)) {
    const last = js.filter((j) => j.started_at).slice(-TINY_WINDOW);
    const tiny = last.filter((j) => j.ended_at && Date.parse(j.ended_at) - Date.parse(j.started_at) < TINY_MIN * MIN);
    if (tiny.length >= TINY_COUNT) out.push({ kind: 'TINY', key: routine, text: `${routine}: ${tiny.length} of its last ${last.length} sessions ran under ${TINY_MIN} min; the start cost outweighs the work: batch them (a longer hold, or answer the kind with no model)` });
  }
  return out;
}

/** Everything `hq status`, the digest and the board site show, read once. */
export function snapshot(nowMs = Date.now()) {
  db();
  const json = (name, d) => { try { return JSON.parse(cursor(name) ?? 'null') ?? d; } catch { return d; } };
  const deferred = json('coordinator:deferred', {});
  const lim = json('usage-limit', null);
  const limit = lim?.until > nowMs ? lim.until : 0;
  const jobsOf = (st) => { try { return all(`SELECT * FROM jobs WHERE status = ? ORDER BY priority, created_at, id`, st); } catch { return []; } }; // no queue yet
  const beat = cursor('coordinator:beat') === null ? null : Number(cursor('coordinator:beat'));
  const sources = sourceHealth(nowMs); const queued = jobsOf('queued'); const running = jobsOf('running');
  const finished = jobsOf('done').sort((a, b) => a.id - b.id);
  return {
    at: iso(nowMs), beat, sources, runs: lastRuns(nowMs), queued, running, claims: claims(), slots: json('slots', []), deferred, limit, seat: cursor('coordinator:seat'), dailySessions: cursor('coordinator:daily-sessions'),
    finished: finished.slice(-12).reverse(),
    findings: findings({ sources, queued, deferred, limitUntil: limit, finished: finished.filter((j) => !String(j.note ?? '').startsWith('idle')), beat }, nowMs),
  };
}

/** The short form every agent reads when its session opens (the gate prints it): who runs what, who holds what, what lags. */
export function digest(s = snapshot()) {
  const out = [];
  const bad = s.sources.filter((x) => x.state === 'failing' || x.state === 'stale');
  if (bad.length) out.push(`STALE CONTEXT: ${bad.map((x) => `${x.name} (${x.state}, ${x.ageMin === null ? 'never read' : `last good ${x.ageMin} min ago`}: ${WHAT[x.name] ?? x.name})`).join('; ')}. Do not treat "nothing new" from these as fact; say so in the run report.`);
  if (s.running.length) out.push(`Running now: ${s.running.map((j) => `${j.routine} (${String(j.reason).slice(0, 60)})`).join('; ')}`);
  if (s.queued.length) out.push(`Queued: ${s.queued.map((j) => `${j.routine} p${j.priority} (${String(j.reason).slice(0, 60)}${s.deferred[j.id] ? `; waits: ${s.deferred[j.id]}` : ''})`).join('; ')}`);
  const other = s.findings.filter((f) => f.kind !== 'SOURCE');
  if (other.length) out.push(`Coordinator: ${other.map((f) => f.text).join(' · ').slice(0, 500)}`);
  return out;
}
