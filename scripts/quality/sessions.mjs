// Agent sessions in hq.db (ported from FN hq bin/lib/sessions.mjs, 2026-12-02): every session a routine opens is one row, from the
// moment its job is queued until it ends, with a status, the reason it was owed, the task ids it touched and its conversation
// condensed from the Claude transcript. Before this, a finished session was a job row (reason, note) and a tick log; what it said
// and did lived only in ~/.claude/projects, where no agent or board looked.
// Tables: sessions (one row per session), session_tasks (a task has many sessions, a session may touch several tasks),
// session_messages (the condensed conversation, rewritten by `ingest`).
// Status: in-queue (owed, not started) · pending (waits: usage limit / not_before) · in-process · done · stuck · failed · killed.
// Every write here is best effort: queue.mjs calls it inside try/catch, so the queue stays the source of truth.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { all, exec, get, open, run } from './hqdb.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, routine TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, prompt TEXT, job_id INTEGER,
  summary TEXT, result TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, updated_at TEXT NOT NULL, model TEXT);
CREATE INDEX IF NOT EXISTS sessions_created ON sessions (created_at);
CREATE INDEX IF NOT EXISTS sessions_job ON sessions (job_id);
CREATE TABLE IF NOT EXISTS session_tasks (session_id TEXT NOT NULL, task_key TEXT NOT NULL, PRIMARY KEY (session_id, task_key));
CREATE INDEX IF NOT EXISTS session_tasks_key ON session_tasks (task_key);
CREATE TABLE IF NOT EXISTS session_messages (
  session_id TEXT NOT NULL, idx INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, at TEXT, PRIMARY KEY (session_id, idx));
`;
let ready = null;
// `model` came later (2026-12-04): an hq.db from before gets the column on first open.
const db = () => {
  const d = open();
  if (ready !== d) {
    exec(SCHEMA);
    if (!all('PRAGMA table_info(sessions)').some((c) => c.name === 'model')) exec('ALTER TABLE sessions ADD COLUMN model TEXT');
    ready = d;
  }
  return d;
};
const now = () => new Date().toISOString();
export const STATUSES = ['in-queue', 'pending', 'in-process', 'done', 'stuck', 'failed', 'killed'];
// Board ids (TASKS.md rows T-123, human rows N-045) and redo items (R-20261202-1). A version string never matches: one letter, a dash, digits.
const KEY_RE = /\b(?:[TN]-\d{1,4}|R-\d{8}-\d{1,3})\b/g;
export const keysIn = (text = '') => [...new Set(String(text).match(KEY_RE) ?? [])];

/** Insert or update one session row; fields not given keep their value. */
export function upsertSession(s) {
  db();
  const cur = get('SELECT * FROM sessions WHERE id = ?', s.id);
  const row = { ...(cur ?? { created_at: now() }), ...Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined)), updated_at: now() };
  run(`INSERT INTO sessions (id, routine, status, reason, prompt, job_id, summary, result, created_at, started_at, ended_at, updated_at, model)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET routine = excluded.routine, status = excluded.status, reason = excluded.reason, prompt = excluded.prompt,
         job_id = excluded.job_id, summary = excluded.summary, result = excluded.result, started_at = excluded.started_at,
         ended_at = excluded.ended_at, updated_at = excluded.updated_at, model = excluded.model`,
  row.id, row.routine, row.status, row.reason ?? null, row.prompt ?? null, row.job_id ?? null, row.summary ?? null, row.result ?? null,
  row.created_at, row.started_at ?? null, row.ended_at ?? null, row.updated_at, row.model ?? null);
  return row;
}
export function linkTasks(id, keys) {
  db();
  for (const k of keys) run('INSERT OR IGNORE INTO session_tasks (session_id, task_key) VALUES (?, ?)', id, k);
}
const dropPlaceholder = (jobId) => { run('DELETE FROM session_tasks WHERE session_id = ?', `job-${jobId}`); run('DELETE FROM sessions WHERE id = ?', `job-${jobId}`); };

/** A job was queued, merged or deferred: its placeholder row `job-<id>` says what is owed and why it waits. */
export function queued({ jobId, routine, reason, notBefore }, nowMs = Date.now()) {
  const id = `job-${jobId}`;
  const waits = notBefore && Date.parse(notBefore) > nowMs;
  upsertSession({ id, routine, reason, job_id: jobId, status: waits ? 'pending' : 'in-queue', summary: waits ? `waits until ${notBefore}` : null });
  linkTasks(id, keysIn(reason));
}

/** The job's session started: the placeholder becomes the real row (same job, the session id). */
export function started({ id, routine, reason, jobId, startedAt = now() }) {
  db();
  if (jobId) dropPlaceholder(jobId);
  upsertSession({ id, routine, reason, job_id: jobId ?? null, status: 'in-process', created_at: startedAt, started_at: startedAt, ended_at: null });
  linkTasks(id, keysIn(reason));
}

/** Status of a finished session from the job's note ('done', 'killed', 'lost', 'unreported', 'idle: …') or a usage-limit death. */
export const statusOf = ({ note = '', limit = false } = {}) =>
  limit ? 'failed' : /^killed/.test(note) ? 'killed' : /^(lost|failed)/.test(note) ? 'failed' : /^unreported/.test(note) ? 'stuck' : 'done';

/** The session ended. A usage-limit death keeps its row as the record; the job is queued again and gets a new placeholder. */
export function ended(id, { note = null, limit = false } = {}, file) {
  db();
  if (!get('SELECT 1 FROM sessions WHERE id = ?', id)) return 0;
  upsertSession({ id, status: statusOf({ note: note ?? '', limit }), result: note ?? (limit ? 'usage limit' : null), ended_at: now() });
  return ingest(id, file);
}

/** Condense a Claude transcript (jsonl) into messages: user and assistant text, one line per tool call, failed tool results. */
export function condense(jsonl) {
  const out = [];
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
  for (const line of String(jsonl).split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if ((e?.type !== 'user' && e?.type !== 'assistant') || e.isMeta || !e.message) continue;
    const c = e.message.content;
    const parts = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
    for (const p of parts) {
      if (p.type === 'text' && p.text?.trim()) out.push({ role: e.type, kind: 'text', text: clip(p.text.trim(), 6000), at: e.timestamp ?? null });
      else if (p.type === 'tool_use') {
        const i = p.input ?? {};
        const arg = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.description ?? i.prompt ?? '';
        out.push({ role: 'assistant', kind: 'tool', text: clip(`${p.name}${arg ? ` · ${String(arg).replace(/\s+/g, ' ')}` : ''}`, 400), at: e.timestamp ?? null });
      } else if (p.type === 'tool_result' && p.is_error) {
        const t = typeof p.content === 'string' ? p.content : Array.isArray(p.content) ? p.content.map((x) => x.text ?? '').join(' ') : '';
        out.push({ role: 'user', kind: 'error', text: clip(t.replace(/\s+/g, ' '), 300), at: e.timestamp ?? null });
      }
    }
  }
  return out;
}

/** The models a transcript's assistant turns ran on, most used first ('claude-opus-5-5', or 'claude-opus-5-5, claude-haiku-5-5'
 * when a session switched); '<synthetic>' (the CLI's own notices) is not a model. */
export function modelsIn(jsonl) {
  const n = new Map();
  for (const line of String(jsonl).split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const m = e?.type === 'assistant' ? e.message?.model : null;
    if (typeof m === 'string' && m && !m.startsWith('<')) n.set(m, (n.get(m) ?? 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1]).map(([m]) => m);
}

/** The transcript of session `id`. A shift runs in its own worktree, so its project folder is not known: look in each one. */
export function transcriptFile(id, projects = process.env.HQ_TRANSCRIPTS ?? join(homedir(), '.claude/projects')) {
  if (!/^[0-9a-f-]{8,}$/i.test(String(id)) || !existsSync(projects)) return null;
  for (const d of readdirSync(projects)) { const f = join(projects, d, `${id}.jsonl`); if (existsSync(f)) return f; }
  return null;
}

/** Read the session's transcript into session_messages (rewrites them) and link every task it names. Returns the message count. */
export function ingest(id, file = transcriptFile(id)) {
  db();
  if (!file || !existsSync(file)) return 0;
  const jsonl = readFileSync(file, 'utf8');
  const msgs = condense(jsonl);
  const models = modelsIn(jsonl);
  exec('BEGIN');
  try {
    run('DELETE FROM session_messages WHERE session_id = ?', id);
    msgs.forEach((m, i) => run('INSERT INTO session_messages (session_id, idx, role, kind, text, at) VALUES (?, ?, ?, ?, ?, ?)', id, i, m.role, m.kind, m.text, m.at));
    const first = msgs.find((m) => m.role === 'user' && m.kind === 'text');
    if (first) run('UPDATE sessions SET prompt = coalesce(prompt, ?) WHERE id = ?', first.text, id);
    if (models.length) run('UPDATE sessions SET model = ? WHERE id = ?', models.join(', '), id);
    exec('COMMIT');
  } catch (e) { exec('ROLLBACK'); throw e; }
  linkTasks(id, keysIn(msgs.map((m) => m.text).join('\n')));
  return msgs.length;
}

/** The running sessions' conversations so far (the coordinator calls it every few minutes). */
export const refreshRunning = () => (db(), all("SELECT id FROM sessions WHERE status = 'in-process'").reduce((n, s) => n + ingest(s.id), 0));

// ---------- reads ----------
export function list({ limit = 20, status = null, task = null } = {}) {
  db();
  const rows = all(`SELECT s.id, s.routine, s.status, s.reason, s.summary, s.result, s.created_at, s.started_at, s.ended_at, s.job_id, s.model,
      (SELECT count(*) FROM session_messages m WHERE m.session_id = s.id) AS messages
    FROM sessions s
    WHERE (?1 IS NULL OR s.status = ?1) AND (?2 IS NULL OR EXISTS (SELECT 1 FROM session_tasks t WHERE t.session_id = s.id AND t.task_key = ?2))
    ORDER BY coalesce(s.started_at, s.created_at) DESC LIMIT ?3`, status, task, limit);
  const by = new Map();
  for (const t of all('SELECT session_id, task_key FROM session_tasks')) (by.get(t.session_id) ?? by.set(t.session_id, []).get(t.session_id)).push(t.task_key);
  return rows.map((r) => ({ ...r, tasks: by.get(r.id) ?? [] }));
}
export function detail(id) {
  db();
  const s = get('SELECT * FROM sessions WHERE id = ?', id) ?? get("SELECT * FROM sessions WHERE id LIKE ? || '%' ORDER BY created_at DESC", id);
  if (!s) return null;
  return { ...s, tasks: all('SELECT task_key FROM session_tasks WHERE session_id = ?', s.id).map((r) => r.task_key),
    messages: all('SELECT role, kind, text, at FROM session_messages WHERE session_id = ? ORDER BY idx', s.id) };
}

/** One-time fill from the jobs table (every job that ran keeps its session id), so the history starts before this module. */
export function backfill() {
  db();
  let n = 0;
  if (!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'")) return 0;
  for (const j of all("SELECT * FROM jobs WHERE session IS NOT NULL AND started_at IS NOT NULL")) {
    if (get('SELECT 1 FROM sessions WHERE id = ?', j.session)) continue;
    const status = j.status === 'running' ? 'in-process' : statusOf({ note: j.note ?? '' });
    upsertSession({ id: j.session, routine: j.routine, status, reason: j.reason, job_id: j.id, result: j.note, created_at: j.started_at, started_at: j.started_at, ended_at: j.ended_at });
    linkTasks(j.session, keysIn(j.reason));
    ingest(j.session);
    n++;
  }
  return n;
}

// ---------- the web board (ops.archestack.com, Sessions page) ----------
// The board is behind a password, but a transcript can still quote a key a command printed: mask anything key-shaped before it leaves.
const KEYISH = /\b(ghp_|github_pat_|gho_|sk-ant-|sk-|xox[abp]-|AKIA|eyJ)[\w.-]{8,}|\b[A-Fa-f0-9]{40,}\b|((?:password|passwd|token|secret|api[_-]?key)\s*[=:]\s*)\S+/gi;
export const redact = (s) => String(s ?? '').replace(KEYISH, (m, _p, kv) => (kv ? `${kv}[hidden]` : '[hidden]'));
export const BOARD_SESSIONS = 60;
/** The latest sessions as the board's list shows them (pushed with the agents flow, one KV write). Small: the flow's cap is 64 KB. */
export function boardList(limit = BOARD_SESSIONS) {
  return list({ limit }).map((s) => ({ id: s.id, routine: s.routine, status: s.status, reason: redact(s.reason ?? '').slice(0, 160),
    result: redact(s.result ?? '').slice(0, 80) || null, at: s.started_at ?? s.created_at, end: s.ended_at, tasks: s.tasks.slice(0, 6), msgs: s.messages,
    model: s.model ?? null }));
}
export const BOARD_MSGS = 160; export const BOARD_TEXT = 1500;
/** One session for the board's drawer: its last BOARD_MSGS messages, each clipped, keys masked. */
export function boardDetail(id) {
  const d = detail(id);
  if (!d) return null;
  const msgs = d.messages.slice(-BOARD_MSGS);
  return { id: d.id, routine: d.routine, status: d.status, reason: redact(d.reason), result: redact(d.result), at: d.started_at ?? d.created_at, end: d.ended_at, model: d.model ?? null,
    tasks: d.tasks, prompt: redact(d.prompt ?? '').slice(0, 3000), dropped: d.messages.length - msgs.length,
    messages: msgs.map((m) => ({ r: m.role, k: m.kind, t: redact(m.text).slice(0, BOARD_TEXT), at: m.at })) };
}
/** Ended sessions whose conversation the board does not have yet, newest first (ended within `hours`). */
export const toPush = (hours = 48, nowMs = Date.now()) => (db(), all(`SELECT s.id FROM sessions s WHERE s.ended_at >= ? AND s.status NOT IN ('in-queue', 'pending', 'in-process')
  AND NOT EXISTS (SELECT 1 FROM cursors c WHERE c.name = 'board:session:' || s.id) ORDER BY s.ended_at DESC`, new Date(nowMs - hours * 36e5).toISOString()).map((r) => r.id));
