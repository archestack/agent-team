#!/usr/bin/env node
// Runs an Archestack routine from a launchd tick (every 3 min) instead of the app's scheduled tasks (the owner 2026-11-19: no model
// session that only finds no work; prompts live in this repo). Per tick, no model:
//   1. one agent slot free? (--max-running, default 1; a run older than --timeout is killed)
//   2. a slot due? Slots (--at HH:MM,.. or --minutes 7,37) are catch-up windows that run once.
//   0. HQ_PAUSED=true (env or .env): log `paused` and end, nothing else runs.
//   3. the routine's own shell gate (agent-team-gate.sh precheck | supervise, read from origin/main): STOP/FULL/IDLE log one
//      line and end here; only GO/JOBS spawns `claude -p` with the routine prompt + the gate output.
// Usage: node scripts/quality/tick.mjs <routine> (--at HH:MM,.. | --minutes M,..) [--hours a-b] [--timeout min] [--max-running n] [--model m] [--dry]
// Since 2026-11-27 one coordinator (scripts/quality/coordinator.mjs, one launchd job) calls this for every routine instead of four launchd ticks:
//   --plan                    steps 0-2 only: reap, then print `PLAN {routine, running, max, paused, slot, runs}`; the due slot is consumed
//                             here and becomes a job in the coordinator's queue. Starts nothing.
//   --job <id> --reason <t>   the coordinator starts an owed job: no slot check; the gate runs as always and its answer is printed as
//                             `STARTED {sessionId, pid, log}` | `GATED <line>` | `FULL` | `PAUSED`. The session is told the reason.
// Without either flag it is the per-routine launchd tick it was (the rollback path, install-ticks.sh).
// Test hooks: TICK_STATE (state dir), TICK_NOW ("YYYY-MM-DD HH:MM"), TICK_GATE (shell command that prints the gate output).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ROOT } from './lib.mjs';
import { dailySessions } from './hqdb.mjs';
import { buildPrompt, claudeAuth, ROUTINE_ENV, dueSlot, expectationsFor, isUrgent, mcpArgs, mergeState, parseGate, scoutGate, slotsOf, unchangedSince, watchdogAlerts, workPrint } from './tick-lib.mjs';

const args = process.argv.slice(2);
const routine = args[0];
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i > 0 ? args[i + 1] : d; };
const list = (s) => (s || '').split(',').filter(Boolean);
if (!routine || routine.startsWith('--')) { console.error('usage: tick.mjs <routine> (--at HH:MM,..|--minutes M,..) [--hours a-b] [--timeout min] [--max-running n] [--model m] [--dry]'); process.exit(2); }

const GATE_CMD = {
  'archestack-autopilot-20m': 'precheck',
  'archestack-supervisor': 'supervise',
  'archestack-scout': 'scout', // computed here, no shell gate
  'archestack-studio': 'studio-gate', // the owner 2026-11-23: Studio prod release, health, one harness feature
  'archestack-lead': 'lead-gate', // the owner 2026-11-28: the thinking coordinator; started by coordinator.mjs on changed stuck signals, never by a slot
};
if (!GATE_CMD[routine] && !process.env.TICK_GATE) { console.error(`unknown routine ${routine}`); process.exit(2); }
const [fromH, toH] = opt('hours', '0-24').split('-').map(Number);
const slots = slotsOf({ at: list(opt('at')), minutes: list(opt('minutes')).map(Number), fromH, toH });
const timeoutMin = Number(opt('timeout', 90));
const maxRunning = Number(opt('max-running', 1));
const model = opt('model', 'sonnet'); // the owner 2026-11-12: Opus only where a run ships code to prod; the owner decides for the shift
const dry = args.includes('--dry');
const plan = args.includes('--plan');
const jobId = opt('job', null);
const jobReason = opt('reason', '');

const dir = process.env.TICK_STATE || join(homedir(), '.local/state/archestack-hq/tick');
mkdirSync(join(dir, 'runs'), { recursive: true });
const stateFile = join(dir, `${routine}.json`);
const logFile = join(dir, `${routine}.log`);
const log = (m) => { if (!dry) appendFileSync(logFile, `[${new Date().toISOString()}] ${m}\n`); };
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
state.runs ??= [];
state.slots ??= [];
// save(): under a mkdir lock (10 s stale, 2 s cap), re-read the file, merge it with this tick's state (tick-lib mergeState) and rename into
// place, so overlapping ticks add to each other's runs instead of erasing them. The merge flows back into `state`. A lock held past the cap
// is skipped: a late write still beats losing the run.
const lockDir = `${stateFile}.lock`;
const lock = () => {
  const until = Date.now() + 2000;
  for (;;) {
    try { mkdirSync(lockDir); return true; } catch {
      try { if (Date.now() - statSync(lockDir).mtimeMs > 10000) { rmSync(lockDir, { recursive: true, force: true }); continue; } } catch { continue; }
      if (Date.now() > until) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
};
const save = () => {
  if (dry) return;
  const locked = lock();
  try {
    let disk = {};
    try { disk = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* none or half-written: this tick's state stands */ }
    const merged = mergeState(disk, state);
    merged.runs = merged.runs.slice(-500);
    merged.slots = merged.slots.slice(-100);
    Object.assign(state, merged);
    writeFileSync(`${stateFile}.${process.pid}.tmp`, JSON.stringify(state, null, 2));
    renameSync(`${stateFile}.${process.pid}.tmp`, stateFile);
  } finally { if (locked) rmSync(lockDir, { recursive: true, force: true }); }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Watchdog (not the supervisor, not a model): every hour, whichever routine's tick fires first. The 12 h cycle must have run, the protected
// files must match origin/main (a merged pull request is the approval). An alert goes to STATE/ALERT.md (STATUS.md prints it) and one macOS notification when it is new.
function watchdog() {
  const now = Date.now();
  if (dry || now - Date.parse(state.watchdogAt ?? 0) < 36e5) return;
  state.watchdogAt = new Date(now).toISOString();
  const q = process.env.AGENT_TEAM_QUALITY ?? join(homedir(), '.local/state/archestack-hq/quality');
  const reviews = existsSync(join(q, 'reviews.jsonl')) ? readFileSync(join(q, 'reviews.jsonl'), 'utf8').split('\n').filter(Boolean) : [];
  let lastReview = null;
  try { lastReview = JSON.parse(reviews.at(-1) ?? 'null')?.at ?? null; } catch { /* unreadable: no alert */ }
  // ROOT, not the supervisor's worktree: ROOT is what the ticks run, and a worktree at an older main would read as drift
  const chk = spawnSync('node', [join(ROOT, 'scripts/quality/protected.mjs'), 'check', '--fetch', '--root', ROOT], { encoding: 'utf8', timeout: 60000 });
  const driftLines = (chk.stdout || '').split('\n').filter((l) => l.startsWith('DRIFT ')).map((l) => l.slice(6));
  const probes = existsSync(join(q, 'health-probe.jsonl')) ? readFileSync(join(q, 'health-probe.jsonl'), 'utf8').split('\n').filter(Boolean).slice(-2).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }) : [];
  const probeFailing = probes.length === 2 && probes.every((x) => !x.ok) ? probes.at(-1).failing ?? [] : [];
  const alerts = watchdogAlerts({ now, lastReview, driftLines, probeFailing });
  const alertFile = join(q, 'ALERT.md');
  const text = alerts.map((a) => `- ${a}`).join('\n');
  const prev = existsSync(alertFile) ? readFileSync(alertFile, 'utf8').trim() : '';
  if (text === prev) return;
  mkdirSync(q, { recursive: true });
  if (text) {
    writeFileSync(alertFile, `${text}\n`);
    try { execFileSync('osascript', ['-e', `display notification ${JSON.stringify(alerts[0].slice(0, 120))} with title "Archestack agents"`]); } catch { /* no GUI session */ }
    log(`alert: ${alerts.join(' | ')}`);
  } else { writeFileSync(alertFile, ''); log('alert cleared'); }
}
// HQ_PAUSED (the owner 2026-11-24): one true/false switch pauses all of HQ. This process's env wins, else the repo's .env; `pnpm hq:pause on|off`
// sets both it and the repo variable the scheduled workflows read. Paused: no probe, no watchdog (a paused cycle is not a miss), no slot starts a
// run; runs already going still end or time out below.
const readEnv = () => existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : '';
const envText = readEnv();
const pausedVal = process.env.HQ_PAUSED ?? envText.match(/^HQ_PAUSED=["']?([A-Za-z0-9]+)/m)?.[1] ?? '';
const paused = /^(true|1|on|yes)$/i.test(pausedVal);
// The health probe (no model, E2): the script keeps its own 15-minute throttle, so any tick may call it.
if (!dry && !paused) spawnSync('node', [join(ROOT, 'scripts/quality/probe.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env } });
if (!paused) try { watchdog(); } catch (e) { log(`watchdog failed: ${e?.message ?? e}`); }
save();

// Close finished runs; kill the ones past the timeout (their process group: the agent and what it spawned).
for (const r of state.runs) {
  if (r.status !== 'running') continue;
  // No import into the desktop app (2026-12-02, as FN hq): every session is a row in hq.db (sessions.mjs) and on the board's Sessions
  // page, and a routine session opened in the app's sidebar on every run.
  if (!alive(r.pid)) { r.status = 'done'; r.endedAt = new Date().toISOString(); continue; }
  const age = (Date.now() - Date.parse(r.startedAt)) / 60000;
  if (age >= timeoutMin && !dry) {
    try { process.kill(-r.pid, 'SIGTERM'); } catch { try { process.kill(r.pid, 'SIGTERM'); } catch { /* gone */ } }
    Object.assign(r, { status: 'killed', endedAt: new Date().toISOString() });
    log(`killed pid ${r.pid} after ${Math.round(age)} min (timeout ${timeoutMin})`);
  }
}
state.runs = state.runs.slice(-500); // ~10 days of shifts: effectiveness.mjs measures any window from these records
save();

const nowStr = process.env.TICK_NOW || new Date().toLocaleString('sv-SE').slice(0, 16); // local "YYYY-MM-DD HH:MM"
const [day, cur] = nowStr.split(' ');
const runningNow = state.runs.filter((r) => r.status === 'running').length;
if (plan) {
  // The coordinator's planning call: nothing starts here. A paused HQ consumes no slot (the catch-up window runs it after the pause).
  const due = paused ? null : dueSlot(slots, day, cur, state.slots);
  if (due && !dry) { state.slots = [...state.slots, due].slice(-100); save(); }
  console.log(`PLAN ${JSON.stringify({ routine, running: runningNow, max: maxRunning, paused, slot: due, runs: state.runs.slice(-12).map((r) => ({ sessionId: r.sessionId, status: r.status, job: r.job ?? null, log: r.log, startedAt: r.startedAt, endedAt: r.endedAt ?? null })) })}`);
  process.exit(0);
}
if (runningNow >= maxRunning) { if (jobId) console.log(`FULL ${runningNow} of ${maxRunning} running`); process.exit(0); }
const slot = jobId ? `job#${jobId}` : dueSlot(slots, day, cur, state.slots);
if (!slot) process.exit(0);
if (!dry && !jobId) { state.slots = [...state.slots, slot].slice(-100); save(); } // consumed even when the gate says no: once per window
if (paused) {
  if (jobId) console.log(`PAUSED HQ_PAUSED=${pausedVal}`);
  if (dry) { console.log(`would pause ${routine}: slot ${slot}, HQ_PAUSED=${pausedVal}`); process.exit(0); }
  log(`paused (slot ${slot}): HQ_PAUSED=${pausedVal}`);
  process.exit(0);
}

// Urgent work (a severe redo, a failing probe, the owner's line: tick-lib isUrgent) starts past the daily pacing and window (hqdb dailySessions).
const reasonRaw = process.env.HQ_JOB_REASON ?? jobReason;
const urgent = isUrgent(reasonRaw);
function budgetNow(reserve = false) {
  const budget = dailySessions({ envText: reserve ? readEnv() : envText, reserve, urgent });
  if (!budget.why) return;
  if (jobId || dry) console.log('SESSION_WAIT ' + budget.why);
  log('session waits: ' + budget.why);
  process.exit(0);
}

budgetNow();

// The scout's gate is computed here (no shell gate): weekly, and only with measured pain (effectiveness.jsonl's last snapshot).
function scoutVerdict() {
  const q = process.env.AGENT_TEAM_QUALITY ?? join(homedir(), '.local/state/archestack-hq/quality');
  let flags = [];
  try { flags = JSON.parse(readFileSync(join(q, 'effectiveness.jsonl'), 'utf8').trim().split('\n').at(-1)).flags ?? []; } catch { /* no snapshot yet: no pain known */ }
  flags = flags.filter((k) => !['PROTECTED-DRIFT', 'PATCH'].includes(k)); // the owner's to act on, nothing a search can fix
  const lastStart = state.runs.filter((r) => r.startedAt).at(-1)?.startedAt ?? null;
  return `${scoutGate({ lastStart, now: Date.now(), flags, stopped: existsSync(join(q, 'STOP')) }).line}\n`;
}

// The gate: always against origin/main's scripts (the shared checkout may sit on another branch).
const cmd = process.env.TICK_GATE
  || `cd ${ROOT} && git-archestack fetch -q origin </dev/null && git-archestack show origin/main:scripts/agent-team-gate.sh </dev/null | bash -s -- ${GATE_CMD[routine]}`;
const g = routine === 'archestack-scout' ? { stdout: scoutVerdict() } : spawnSync('bash', ['-c', cmd], { encoding: 'utf8', timeout: 10 * 60000 });
const gateOut = (g.stdout || '') + (g.stderr && !g.stdout ? g.stderr : '');
const gate = parseGate(gateOut);

// The no-change gate (the owner 2026-12-09): a GO that names the same work as the last start, with no branch pushed or merged since, starts no
// session for UNCHANGED_HOLD_H (tick-lib workPrint/unchangedSince). The heads come from one ls-remote per repo; unreadable = no check.
function remoteHeads() {
  if (process.env.TICK_REFS !== undefined) return process.env.TICK_REFS;
  if (process.env.TICK_GATE) return null; // a test gate has no remote: the check is off unless the test passes TICK_REFS
  const read = (d) => {
    const r = spawnSync('bash', ['-c', `cd ${JSON.stringify(d)} && git-archestack ls-remote origin 'refs/heads/*' </dev/null`], { encoding: 'utf8', timeout: 60000 });
    return r.status === 0 && r.stdout.trim() ? r.stdout.split('\n').filter((l) => l && !/\trefs\/heads\/bot\//.test(l)).sort().join('\n') : null;
  };
  const hq = read(ROOT);
  const studio = routine === 'archestack-studio' ? read(process.env.STUDIO_REPO || join(homedir(), 'dev/archestack-studio')) : '';
  return hq === null || studio === null ? null : `${hq}\n${studio}`;
}
let print = null;
const clockMs = process.env.TICK_NOW ? Date.parse(process.env.TICK_NOW.replace(' ', 'T')) : Date.now(); // TICK_NOW: local time, tests
if (gate.verdict === 'GO' || gate.verdict === 'JOBS') {
  const refs = remoteHeads();
  if (refs !== null) {
    print = workPrint({ routine, reason: reasonRaw, gateLine: gate.line, refs });
    const idle = unchangedSince({ print, last: state.lastGo ?? null, nowMs: clockMs, urgent });
    if (idle) Object.assign(gate, { verdict: 'IDLE', line: idle, wt: null });
  }
}

if (gate.verdict === 'GO' || gate.verdict === 'JOBS') {
  const file = join(ROOT, 'agent-team/routines', `${routine}.md`);
  const expFile = join(ROOT, 'EXPECTATIONS.md');
  const prompt = buildPrompt(routine, file, readFileSync(file, 'utf8'), gateOut, existsSync(expFile) ? expectationsFor(routine, readFileSync(expFile, 'utf8')) : '', jobReason);
  if (dry) { console.log(`would start ${routine}: slot ${slot}, gate ${gate.line}`); process.exit(0); }
  budgetNow(true);
  const sessionId = randomUUID();
  const runLog = join(dir, 'runs', `${day}T${cur.replace(':', '')}-${routine}-${sessionId.slice(0, 8)}.log`);
  const out = openSync(runLog, 'a');
  // ARCHESTACK_ROUTINE / ARCHESTACK_AGENT: the guard reads the routine from the process env, which the agent cannot rewrite, and fails closed
  // when it errs. MCP: only Playwright (tick-lib mcpArgs); the scout gets no connectors at all (--strict-mcp-config with no config file).
  const extra = mcpArgs(routine);
  // HQ_WORKDIR: the shared checkout the sessions work in; ROOT may be the coordinator's runtime clone (install-coordinator.sh)
  const child = spawn('claude', ['-p', prompt, '--model', model, '--permission-mode', 'bypassPermissions', '--disallowedTools', 'Agent,Task', '--session-id', sessionId, '--name', `[Archestack] ${routine} · ${cur}`, ...extra],
    { cwd: process.env.HQ_WORKDIR || ROOT, detached: true, stdio: ['ignore', out, out], env: { ...process.env, ...ROUTINE_ENV, ARCHESTACK_ROUTINE: routine, ARCHESTACK_AGENT: '1', ...(jobId ? { ARCHESTACK_JOB: String(jobId) } : {}), ...claudeAuth(envText) } });
  child.unref();
  state.runs.push({ sessionId, pid: child.pid, startedAt: new Date().toISOString(), status: 'running', slot, log: runLog, ...(jobId ? { job: Number(jobId) } : {}) });
  if (print) state.lastGo = { print, at: new Date(clockMs).toISOString() };
  save();
  if (jobId) console.log(`STARTED ${JSON.stringify({ sessionId, pid: child.pid, log: runLog })}`);
  log(`started pid ${child.pid} session ${sessionId} (${model}, slot ${slot}, gate ${gate.line})`);
  process.exit(0);
}

// No work: one line, no model. The supervisor's IDLE still records its run, as its prompt used to.
if (gate.verdict === 'IDLE' && gate.wt && !dry) {
  spawnSync('node', [join(gate.wt, 'scripts/quality/quality.mjs'), 'run', '--routine', 'supervisor', '--who', 'supervisor', '--did', `skipped: ${gate.line}`], { encoding: 'utf8', timeout: 60000 });
}
if (dry) { console.log(`would gate ${routine}: slot ${slot}, ${gate.line}`); process.exit(0); }
if (jobId) console.log(`GATED ${gate.line}`);
log(`gated (slot ${slot}): ${gate.line}`);
