// Pure helpers for tick.mjs (the launchd tick that runs an Archestack routine). No I/O, so selftest.mjs covers them directly.
import { createHash } from 'node:crypto';

/** Sorted "HH:MM" slots of a day: fixed times (`at`), or `minutes` past every hour in [fromH, toH). */
export function slotsOf({ at = [], minutes = [], fromH = 0, toH = 24 }) {
  const out = new Set(at);
  for (let h = fromH; h < toH; h++) for (const m of minutes) out.add(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
  return [...out].sort();
}

/**
 * A slot is a catch-up window: due from its time until the next slot, once. A Mac that slept through :07 still
 * runs it on the first tick after wake. Returns the "<day> <HH:MM>" key of the due slot, or null.
 * @param {string[]} slots sorted "HH:MM"; @param {string} day "YYYY-MM-DD"; @param {string} cur "HH:MM"
 * @param {string[]} consumed keys already handled (run started, or gated with no work)
 */
export function dueSlot(slots, day, cur, consumed) {
  for (let i = slots.length - 1; i >= 0; i--) {
    if (slots[i] > cur) continue;
    const key = `${day} ${slots[i]}`;
    return consumed.includes(key) ? null : key;
  }
  return null;
}

/**
 * The state file is written by every tick, and ticks overlap (jobs start 30-100 ms apart, a --plan reaps while a --job spawns). A save from a
 * stale startup read erased the other tick's new run; the coordinator then marked the live job lost and started it again (A-20261130-9).
 * Pure: the on-disk state and this tick's state become one. Runs are united by sessionId, an ended run beats a running one (a reaped run
 * must not come back to life), slots are united, every other key is this tick's.
 */
export function mergeState(disk = {}, mine = {}) {
  const byId = new Map();
  for (const r of [...(disk.runs ?? []), ...(mine.runs ?? [])]) {
    const old = byId.get(r.sessionId);
    if (!old || r.status !== 'running' || old.status === 'running') byId.set(r.sessionId, r);
  }
  const runs = [...byId.values()].sort((a, b) => Date.parse(a.startedAt ?? 0) - Date.parse(b.startedAt ?? 0));
  const slots = [...new Set([...(disk.slots ?? []), ...(mine.slots ?? [])])];
  return { ...disk, ...mine, runs, slots };
}

/** First gate line that is a verdict: STOP | FULL | GO | IDLE | JOBS (agent-team-gate.sh precheck, supervise). */
export function parseGate(out = '') {
  const lines = out.split('\n').map((l) => l.trim());
  const line = lines.find((l) => /^(STOP|FULL|GO|IDLE|JOBS)\b/.test(l)) ?? '';
  const [verdict = 'ERROR', ...rest] = line.split(' ');
  const wt = lines.find((l) => l.startsWith('wt='))?.slice(3) ?? null;
  return { verdict: line ? verdict.replace(/[:,]$/, '') : 'ERROR', line: line || '(no verdict line)', wt, detail: rest.join(' ') };
}

/** The prompt of a run: the app's own scheduled-task wrapper (the routine guard hook finds the routine by its name), the routine text, the gate output. */
export function buildPrompt(routine, file, body, gateOut, expectations = '', job = '') {
  const text = body.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  return `<scheduled-task name="${routine}" file="${file}">
This is an automated run of a scheduled task. The user is not present to answer questions. For implementation details, execute autonomously without asking clarifying questions — make reasonable choices and note them in your output.

Before using tools, name the job's measurable outcome and the evidence that will count as done. Work on that outcome within this session. Report what changed, or the exact blocker and next action.

${text}${expectations ? `\n\nEXPECTATIONS (the owner's standard, EXPECTATIONS.md; every report's DID ends with "Advanced: E<n>" or "Advanced: none, <why>"):\n${expectations.trim()}` : ''}

GATE (already run by the tick, no model; do not run it again):
${gateOut.trim()}${job ? `\n\nJOB (why the coordinator started this session, scripts/quality/coordinator.mjs; take these first where your procedure allows):\n${job.trim()}` : ''}
</scheduled-task>`;
}

/**
 * What a routine reads of EXPECTATIONS.md (the owner 2026-11-23, token-cost duty): the graders (supervisor, scout) get the whole file; a working
 * routine gets each E's title and first line (about a third of the size) and reads a section whole when its item moves that E.
 */
export const FULL_EXPECTATIONS = ['archestack-supervisor', 'archestack-scout'];
export function expectationsFor(routine, text = '') {
  if (!text || FULL_EXPECTATIONS.includes(routine)) return text;
  const lines = text.split('\n');
  const out = [];
  lines.forEach((l, i) => {
    const m = /^## (E\d+ .*?)\s*(<!--.*-->)?\s*$/.exec(l);
    if (!m) return;
    const next = (lines.slice(i + 1).find((x) => x.trim()) ?? '').replace(/^- /, '').trim();
    const max = /^E7 /.test(m[1]) ? 2000 : 150; // E7, the limits that never move, stays whole
    out.push(`${m[1]}: ${next.length > max ? `${next.slice(0, max)}…` : next}`);
  });
  if (!out.length) return text;
  const order = /Conflict order:[^\n]*/.exec(text)?.[0] ?? '';
  return `Digest of EXPECTATIONS.md (\`grep -n '^## E' EXPECTATIONS.md\`, then read the section your item moves). ${order}\n${out.join('\n')}`;
}

/** The MCP servers a routine gets (token-cost duty, the owner 2026-11-23): 169 tick transcripts used Playwright and no other server, so the
 * user-level servers (Linear, Context7, the Archestack MCP) are not loaded. The scout gets none at all. */
export const ROUTINE_MCP = JSON.stringify({ mcpServers: { playwright: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp'], env: {} } } });
export const mcpArgs = (routine) => (routine === 'archestack-scout' ? ['--strict-mcp-config'] : ['--strict-mcp-config', '--mcp-config', ROUTINE_MCP]);

/** Auto-memory off for unattended sessions (token-cost duty 2026-12-04): the owner's per-project MEMORY.md and the memory instructions were
 * 4.8k of a 33.5k first call (measured with a bare `claude -p`, 28.7k with this variable). A routine's rules live in the repo, not in the owner's notes. */
export const ROUTINE_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

/** `claude -p` under launchd cannot read the login Keychain ("Not logged in"): pass the long-lived token from the repo's gitignored .env, as the FN tick does. */
export function claudeAuth(envText = '') {
  const m = /^CLAUDE_CODE_OAUTH_TOKEN=(.+)$/m.exec(envText);
  return m ? { CLAUDE_CODE_OAUTH_TOKEN: m[1].trim().replace(/^['"]|['"]$/g, '') } : {};
}

export const SCOUT_EVERY_DAYS = 6;
export const REVIEW_MISSING_H = 26;

/**
 * The scout's no-model gate: weekly, and only when there is pain to search for (a FLAG kind or a lesson with no gate). No pain, no session:
 * a scout that reads the news with nothing to fix spends tokens for nothing. @param {{lastStart?: string|null, now: number, flags: string[], stopped?: boolean}} a
 */
export function scoutGate({ lastStart = null, now, flags = [], stopped = false }) {
  if (stopped) return { verdict: 'STOP', line: 'STOP: STOP file' };
  if (lastStart && now - Date.parse(lastStart) < SCOUT_EVERY_DAYS * 864e5) return { verdict: 'IDLE', line: `IDLE scout ran ${Math.round((now - Date.parse(lastStart)) / 864e5)} d ago (every ${SCOUT_EVERY_DAYS} d)` };
  if (!flags.length) return { verdict: 'IDLE', line: 'IDLE no measured pain to search for (no FLAGs, no ungated lessons)' };
  return { verdict: 'GO', line: `GO scout due; pain: ${flags.slice(0, 5).join(', ')}` };
}

/** Alerts raised by something other than the supervisor: the 12 h cycle did not run, protected files drifted. */
export function watchdogAlerts({ now, lastReview = null, driftLines = [], probeFailing = [] }) {
  const out = [];
  if (lastReview && (now - Date.parse(lastReview)) / 36e5 > REVIEW_MISSING_H) out.push(`EVOLVE-MISSING the 12 h review last ran ${Math.round((now - Date.parse(lastReview)) / 36e5)} h ago (limit ${REVIEW_MISSING_H}): the supervisor did not run it`);
  // The alert is raised once per distinct text (tick.mjs compares it with ALERT.md). Its fingerprint covers every drift line, and each
  // line carries the file's content hash (protected.mjs check), so a second edit to a file that already drifted, or a change in the
  // fourth line, is a new alert (review 2026-11-20: the text held only the first three `kind file` pairs).
  if (driftLines.length) out.push(`PROTECTED-DRIFT ${driftLines.length} issue(s) [${createHash('sha256').update([...driftLines].sort().join('\n')).digest('hex').slice(0, 8)}]: ${driftLines.slice(0, 3).join('; ')}`);
  if (probeFailing.length) out.push(`PROBE-FAIL two probes in a row failed: ${probeFailing.slice(0, 3).join('; ')}`);
  return out;
}

// ---- Fewer sessions (the owner 2026-12-09: the weekly cap ran out on day 4; AS HQ's routines were 9% of it, 158 sessions a week) ----
/** Pure: work that starts at once, past the daily pacing and window: a severe redo, a failing probe, the owner's own line or answer (`@owner`). */
export const isUrgent = (reason = '') => String(reason ?? '').split(' + ').map((r) => r.trim()).some((r) => /^(redo-severe|probe-fail) /.test(r) || /@owner$/.test(r));
export const UNCHANGED_HOLD_H = 12;
/**
 * Pure: what a GO would work on, as a short hash: the routine, the job's reasons (clock slots left out, sorted), the gate's verdict line
 * without the counters that move on their own (slot counts and ages, the seat's usage), and the remote branch heads (`refs`). Two equal
 * prints mean nobody pushed, merged or queued anything new since that start.
 */
export function workPrint({ routine, reason = '', gateLine = '', refs = '' }) {
  const reasons = String(reason ?? '').split(' + ').map((r) => r.trim()).filter((r) => r && !r.startsWith('slot ')).sort().join(' + ');
  const line = String(gateLine).replace(/\s*seat:.*$/, '').replace(/\(\d+ of \d+ slots taken\)/, '').replace(/ages [\d,]+ min/, '').replace(/\s+/g, ' ').trim();
  return createHash('sha256').update([routine, reasons, line, refs].join('\n')).digest('hex').slice(0, 16);
}
/** Pure: the IDLE line when this GO repeats the last start's print within `holdH`, else null. Urgent work never waits here. */
export function unchangedSince({ print, last = null, nowMs, urgent = false, holdH = UNCHANGED_HOLD_H }) {
  if (urgent || !print || !last?.print || last.print !== print) return null;
  const age = nowMs - Date.parse(last.at);
  if (!(age >= 0 && age < holdH * 36e5)) return null;
  return `IDLE unchanged since the last start ${Math.round(age / 60e3)} min ago (same work, no new push or merge; again after ${holdH} h): no session`;
}
