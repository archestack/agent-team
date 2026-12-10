#!/usr/bin/env node
// The coordinator (the owner 2026-11-27): ONE always-on launchd job instead of one launchd tick per routine. It never calls a model, so
// running it costs no tokens; it ticks every LOOP_MS, so the owner's inbox line, a severe redo item or a failing probe is seen within
// half a minute (a git read: GIT_EVERY_MIN), not at the next :07 / :37. A tick:
//   1. plan    every routine's tick.mjs runs with --plan (reap its finished sessions, the health probe, the watchdog, its slots);
//              a due slot is owed to the job queue (queue.mjs) instead of starting a session there;
//   2. events  an open redo item, a failing probe, a new inbox line or answer of the owner's on origin/main, an assignment of the lead's
//              become jobs at once; stuck signals (lead.mjs: no-op streaks, a blocker cited again and again, green PRs nobody merges)
//              start ONE thinking session, the lead (agent-team/lead.md), only when they change: no signal, no session, no tokens;
//   3. qa      every finished builder run is handed to its reviewer (agents.mjs qaHandoff): never the builder, never the owner;
//   4. start   while no usage limit holds, the highest-priority due jobs start through tick.mjs --job (its no-model gate still
//              decides GO / STOP / FULL / IDLE), at most MAX_SESSIONS at once and each routine within its own --max-running;
//   5. board   channel health, claims, the run log and why each queued job waits go to hq.db (board.mjs): `pnpm hq status`,
//              the digest the gate prints to every session, and the Agents view of ops.archestack.com.
// There is no token-budget percentage gate (the owner 2026-11-27): spend is measured and shown; only the seat's real limit stops starts
// (a session that ended on the limit message, or a 5-hour / weekly window the usage card reads as full: past it the seat bills).
// The routine table is install-ticks.sh (one install_tick line per routine); that script is also the rollback.
//   node scripts/quality/coordinator.mjs --loop | --once [--dry]
/* global fetch, AbortSignal, Buffer, URL, setTimeout, clearTimeout */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCKS, ROOT, STATE, readJsonl } from './lib.mjs';
import { cursor, dailySessions, firstTime, forget } from './hqdb.mjs';
import { isUrgent } from './tick-lib.mjs';
import { begin, defer, dueJobs, enqueue, finish, jobs, limitUntil, noteLimit, prune } from './queue.mjs';
import { boardDetail, boardList, refreshRunning, toPush } from './sessions.mjs';
import { importRunRows, mirrorClaims, newlyDown, note, snapshot, tracked } from './board.mjs';
import { assertIndependent, flow, QA_ONLY, qaHandoff, reviewerOf } from './agents.mjs';
import { assignAdd, assignEndJob, assignments, foldIdeas, gather, greenPrs, ideaRecord, ideaWork, leadTrigger, moneyWork, openAssignments, orphans, outcomeTable, signals, steady, TOKEN_BUDGET, workIds, workOffer } from './lead.mjs';

export const FULL_RETRY_MIN = 3; // a job the gate answered FULL is tried again after this long
export const MAX_SESSIONS = 4; // at once, all routines together (before: 3 shifts + supervisor + scout + Studio could run, six)
export const LOOP_MS = 30e3;
const PLAN_TIMEOUT_MS = 180e3;
const START_TIMEOUT_MS = 15 * 60e3; // the supervisor's gate runs the selftest and autograde before it answers
const Q = join(ROOT, 'scripts/quality');
const TICK_DIR = () => process.env.TICK_STATE || join(homedir(), '.local/state/archestack-hq/tick');
const offline = () => process.env.QUALITY_OFFLINE === '1';

/** Sync the engine to archestack/agent-team (scripts/public-sync.mjs --push) at most every PUBLIC_SYNC_H; the result is a channel on the board. */
const PUBLIC_SYNC_H = 6;
function publicSync(nowMs) {
  if (nowMs - Number(cursor('public-sync:at') ?? 0) < PUBLIC_SYNC_H * 36e5) return;
  cursor('public-sync:at', nowMs);
  const r = spawnSync('node', [join(ROOT, 'scripts/public-sync.mjs'), '--push'], { encoding: 'utf8', timeout: 300e3 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const why = out.split('\n').find((l) => /^(LEAK|SYNTAX)|Error|no clone/.test(l)) ?? `exit ${r.status}`;
  note('public-sync', r.status === 0 ? { ok: true, detail: /pushed: \w+/.exec(out)?.[0] ?? 'no change' } : { ok: false, error: why.slice(0, 160) }, nowMs);
  log(`public sync: ${r.status === 0 ? (/pushed: \w+/.exec(out)?.[0] ?? 'no change') : `refused: ${why.slice(0, 160)}`}`);
}
const log = (m) => { try { mkdirSync(TICK_DIR(), { recursive: true }); appendFileSync(join(TICK_DIR(), 'coordinator.log'), `[${new Date().toISOString()}] ${m}\n`); } catch { /* no state folder */ } };

// Slot work per routine: the weekly scout is research and waits behind everything else.
export const PRIORITY = { 'archestack-autopilot-20m': 2, 'archestack-supervisor': 2, 'archestack-studio': 2, 'archestack-scout': 3 };
const SHIFT = 'archestack-autopilot-20m';
// The lead (the owner 2026-11-28) exists only under the coordinator: no clock slot, so it is not an install_tick line (the per-routine launchd
// rollback has no lead). It starts on a changed signal set, LEAD_EVERY_RUNS finished runs, or the backstop below, always through its gate.
export const LEAD = 'archestack-lead';
export const LEAD_ROUTINE = { id: LEAD, args: ['--max-running', '1', '--timeout', '90', '--model', 'opus'], max: 1 };
export const LEAD_BACKSTOP_H = 12; export const LEAD_SIGNALS_MIN = 10; export const LEAD_PRS_MIN = 30;

/** The routine table: the `install_tick <routine> <args...>` lines of install-ticks.sh -> [{ id, args, max }]. Pure. */
export function routinesFrom(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^install_tick\s+([a-z0-9-]+)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const args = m[2].split(/\s+/).filter(Boolean);
    const i = args.indexOf('--max-running');
    out.push({ id: m[1], args, max: i >= 0 ? Number(args[i + 1]) : 1 });
  }
  return out;
}

/**
 * Pure: which due jobs start now. `due` is ordered (priority, age). A routine at its own --max-running waits; at most `max`
 * sessions in all. Nothing here reads a token budget: only the caller's real usage limit stops starts.
 */
export function pick(due, running, { max = MAX_SESSIONS, maxOf = () => 1, maxStarts = Infinity } = {}) {
  const start = []; const deferred = [];
  const n = {}; for (const j of running) n[j.routine] = (n[j.routine] ?? 0) + 1;
  let total = running.length;
  for (const j of due) {
    if ((n[j.routine] ?? 0) >= maxOf(j.routine)) { deferred.push({ job: j, why: `${n[j.routine]} of its ${maxOf(j.routine)} session(s) already running` }); continue; }
    if (total >= max) { deferred.push({ job: j, why: `${max} sessions already running` }); continue; }
    if (start.length >= maxStarts) { deferred.push({ job: j, why: 'another job has priority for the next session' }); continue; }
    start.push(j); n[j.routine] = (n[j.routine] ?? 0) + 1; total++;
  }
  return { start, deferred };
}

// Batching (the owner 2026-11-27: no session for one small task; EXPECTATIONS E13: 5 real items a session). A shift already takes 5
// items of its own and every reason owed to a routine merges into one job. QA is the kind that arrives one by one: the handed
// runs gather until QA_BATCH sessions wait or the oldest has waited QA_HOLD_MIN (12 h since the owner 2026-12-09: fewer sessions; the
// supervisor's precheck batches the same way); a slot or a redo of its own owed to the reviewer starts it at once with the batch.
export const QA_BATCH = 6; export const QA_HOLD_MIN = 720;
const BATCHES = [['qa ', QA_HOLD_MIN, QA_BATCH, 'finished runs gather for one grading session']];
/** Pure: is this job still gathering its batch at `nowMs`? Only a job whose every reason is of one batched kind gathers. */
export function gathering(job, nowMs = Date.now()) {
  const reasons = String(job.reason ?? '').split(' + ');
  const b = BATCHES.find(([prefix]) => reasons.every((r) => r.startsWith(prefix)));
  if (!b || reasons.length >= b[2]) return null;
  const left = b[1] * 60e3 - (nowMs - Date.parse(job.created_at));
  return left > 0 ? `gathering a batch: ${b[3]} (${reasons.length} of ${b[2]}, or ${Math.ceil(left / 60e3)} min more)` : null;
}

/** Pure: the theme of a work item from its text, for the queue's one-theme-per-job rule (queue.mjs joins). */
export const areaTag = (text) => { const t = String(text ?? '').toLowerCase(); return /studio/.test(t) ? 'studio' : /\bsite\b|archestack\.com|sweep|smoke|header|\bcss\b|deploy|page/.test(t) ? 'site' : 'hq'; };
const BUDGET_KEY = { 'archestack-autopilot-20m': 'shift', 'archestack-lead': 'lead', 'archestack-supervisor': 'supervisor', 'archestack-studio': 'studio' };
/** Pure: what a started session is told about its job. A QA-only job is told to grade and build nothing. */
export function jobText(job) {
  const reasons = String(job.reason).split(' + ');
  const lines = [`job #${job.id}, priority ${job.priority}: ${reasons.join(' + ')}`];
  if (reasons.some((r) => r.startsWith('qa '))) lines.push(QA_ONLY);
  const named = reasons.filter((r) => !/^(slot|qa) /.test(r));
  if (job.routine === SHIFT && named.length) lines.push(`Your work is exactly this job's item(s): ${named.join(' + ')}. This job is the pick: skip shift.md's own picking (duties, high rows, role scan) and take nothing else. For a \`duty <id>\` your very first command, before reading or running anything else, is \`node scripts/agent-team-due.mjs take <id>\` (it records the duty at once: a budget cut later must not leave it due and re-offered, R-20261203-4). If the item cannot move, end with \`Advanced: none, <why>\` and record the why on its row (\`· wait on: …\`): it is not offered again until that row changes.`);
  if (reasons.some((r) => r.startsWith('assignment '))) lines.push('The gate printed your ASSIGNMENT (the lead\'s queue): it is your first item, before duties and the board.');
  const b = TOKEN_BUDGET[BUDGET_KEY[job.routine]];
  if (b) lines.push(`Token budget: ${Math.round(b / 1e3)}k priced (fresh input + 0.1 x cache reads + 5 x output; about calls x context). Stay on this job's one theme; read only the files or sections needed for this job; past the budget the guard lets only wrap-up through (commit, push, PR, close the item, the gate report), past 1.5 x only the report: plan to finish under it and leave the rest as a new item.`);
  return lines.join('\n');
}

// ---- events: owed at once, with no model ----
/** Pure: the open redo items addressed to the shifts -> [{ id, severe, round }] (redo.jsonl ops: open, bump, done, close, escalate). */
export function openRedo(recs) {
  const st = new Map();
  for (const r of recs) {
    if (!r?.id) continue;
    if (r.op === 'open') st.set(r.id, { id: r.id, to: r.to, severe: Boolean(r.severe), open: true, round: 1 });
    else if (st.has(r.id) && r.op === 'bump') Object.assign(st.get(r.id), { open: true, round: r.round ?? st.get(r.id).round + 1 }); // the re-grade failed: owed again
    // done waits for its re-grade, close is over, escalate is the owner's (round 3 or a repeat): none of them is owed to a shift (quality.mjs redoItems)
    else if (st.has(r.id) && ['done', 'close', 'escalate'].includes(r.op)) st.get(r.id).open = false;
  }
  return [...st.values()].filter((x) => x.open && x.to === 'shift');
}
/** Pure: a `git diff` of agent-team/inbox.md and HUMAN-TASKS.md -> the reasons it owes: a new open inbox line, a new answer of the owner's. */
export function docEvents(diff = '') {
  const out = []; let file = '';
  for (const l of diff.split('\n')) {
    const f = /^\+\+\+ b\/(.+)$/.exec(l);
    if (f) { file = f[1]; continue; }
    if (file === 'agent-team/inbox.md' && /^\+- \[ \]/.test(l) && !out.includes('inbox: a new line from the owner')) out.push('inbox: a new line from the owner');
    // A dated `- [x] MM-DD · …` line is an agent moving a closed item to the done section (the duty, a probe): not an answer. the owner's answer
    // ticks a bold `**MM-DD · N-…**` idea in place or appends `bỏ` to it.
    if (file === 'HUMAN-TASKS.md' && !/^\+- \[x\] \d\d-\d\d /i.test(l) && (/^\+- \[x\]/i.test(l) || /^\+.*bỏ\s*$/.test(l)) && !out.includes('answer: the owner answered in HUMAN-TASKS.md')) out.push('answer: the owner answered in HUMAN-TASKS.md');
  }
  return out;
}
/**
 * Pure: the last two health probes -> what they owe. Two failures in a row are an outage: `{ key, failing }`, the key being the set of
 * failing probe names and nothing else (no clock, no error text), so one outage starts one shift however long it lasts (2026-11-30: the
 * key held the hour, and a box only a human could switch back on started a shift every hour for 10 h, each one ending "needs the owner").
 * Two healthy probes in a row end it: `{ recovered: true }`, the keys are forgotten and the next outage is owed again. Else null.
 */
export function probeEvent(probes = []) {
  const two = probes.slice(-2);
  if (two.length < 2) return null;
  if (two.every((x) => x.ok)) return { recovered: true };
  if (two.some((x) => x.ok)) return null;
  const failing = two[1].failing ?? [];
  const names = [...new Set(failing.map((f) => String(f).replace(/:[^:]*$/, '').trim()))].sort();
  return { key: `probe:${createHash('sha256').update(names.join('|')).digest('hex').slice(0, 8)}`, failing };
}
function localEvents(nowMs) {
  // the lead's assignments: a concrete task for a shift or the Studio routine starts it without waiting for a slot
  for (const x of openAssignments(assignments(nowMs))) {
    // keyed by its last take too: an assignment reopened after a dead session (takenH) is owed again, once
    if (!firstTime(`assign:${x.id}${x.takenAt ? `:${x.takenAt}` : ''}`)) continue;
    const routine = x.to === 'studio' ? 'archestack-studio' : SHIFT;
    const id = enqueue({ routine, reason: `assignment ${x.id} @${x.to === 'studio' ? 'studio' : areaTag(`${x.item} ${x.brief}`)}`, priority: Math.min(2, Math.max(0, x.priority)) }, nowMs);
    log(`event: assignment ${x.id} (${x.item}) -> ${routine} (job #${id})`);
  }
  for (const r of openRedo(readJsonl('redo.jsonl'))) {
    if (!firstTime(`redo:${r.id}:${r.round}`)) continue;
    const id = enqueue({ routine: SHIFT, reason: `${r.severe ? 'redo-severe' : 'redo'} ${r.id} @${areaTag(`${r.sig} ${r.kind} ${r.found}`)}`, priority: r.severe ? 0 : 1 }, nowMs);
    log(`event: redo ${r.id}${r.severe ? ' (severe)' : ''} -> ${SHIFT} (job #${id})`);
  }
  // the health probe (probe.mjs, every 15 min): also the `site` channel; two failures in a row are an incident for a shift, once per outage
  const probes = readJsonl('health-probe.jsonl').slice(-2);
  const last = probes.at(-1);
  if (last?.at) note('site', last.ok ? { ok: true, at: last.at } : { ok: false, error: (last.failing ?? []).join('; ').slice(0, 200) || 'probe failed', at: last.at }, nowMs);
  const ev = probeEvent(probes);
  if (ev?.recovered) { if (forget('probe:')) log('event: probe healthy twice, the outage is over'); }
  else if (ev && firstTime(ev.key)) { const id = enqueue({ routine: SHIFT, reason: `probe-fail ${ev.failing.slice(0, 2).join('; ').slice(0, 80)} @site`, priority: 0 }, nowMs); log(`event: probe failing twice -> ${SHIFT} (job #${id})`); }
}

/**
 * Pure: which offered work items become shift jobs now. Only while no shift job waits in the queue (a queued one starts first), at most
 * `room` of them, each key once (`seen` = keys offered before): an unchanged item is never offered twice. -> the items to enqueue.
 */
export function workPick({ items = [], queued = 0, seen = () => false, room = 1 }) {
  if (queued > 0) return [];
  const out = [];
  for (const x of items) { if (out.length >= room) break; if (!seen(x.key)) out.push(x); } // seen() records the key: stop at room so the rest stay unseen
  return out;
}
/** Pure: the offer keys a job's reasons used (hqdb firstTime prefixes), so a job that ended with no verdict can put its work back on offer. */
export function workKeys(reason = '') {
  const out = [];
  for (const r of String(reason).split(' + ').map((x) => x.trim())) {
    let m;
    if ((m = /^assignment (A-\d{8}-\d+)/.exec(r))) out.push(`assign:${m[1]}`);
    else if ((m = /^redo(?:-severe)? (R-\d{8}-\d+)/.exec(r))) out.push(`redo:${m[1]}:`);
    else if ((m = /^row (T-\d+)/.exec(r))) out.push(`work:row:${m[1]}:`);
    else if ((m = /^duty (\S+)/.exec(r))) out.push(`work:duty:${m[1]}:`);
  }
  return out;
}
/** A job that ended killed, lost or with no answer moved nothing and said nothing: its work goes back on offer (not an idle gate answer: that work is held elsewhere). */
const release = (j, why) => { const n = workKeys(j.reason).reduce((s, k) => s + forget(k), 0); if (n) log(`job #${j.id}: ${why}, its work is on offer again (${workKeys(j.reason).join(' ')})`); };
/** The locks a job owns (agent-team-gate.sh writes its id into a slot's or claim's `job` file): removed when the job ends, whatever its
 * age (the owner 2026-11-29: a claim lived 6 h by the clock, so a 7-hour session lost it and a dead one held its item for hours). -> names removed. */
export function releaseLocks(jobId, dir = LOCKS) {
  const out = [];
  let names;
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!/^(claim|slot)-/.test(n)) continue;
    let owner;
    try { owner = readFileSync(join(dir, n, 'job'), 'utf8').trim(); } catch { continue; }
    if (owner === String(jobId)) { rmSync(join(dir, n), { recursive: true, force: true }); out.push(n); }
  }
  return out;
}
/** Everything a finished job held: its locks, its assignments (died -> open again once; ended -> dropped for the lead). */
function endJob(j, died) {
  const locks = releaseLocks(j.id);
  let asg = []; try { asg = assignEndJob(j.id, died); } catch (e) { log(`job #${j.id}: assignments not settled: ${e.message}`); }
  if (locks.length || asg.length) log(`job #${j.id} ended${died ? ' (died)' : ''}: released ${[...locks, ...asg.map((x) => `${x.id} ${x.op}`)].join(', ')}`);
}
export const WORK_EVERY_MIN = 5;
/** Named work the clock used to wake shifts for (a due duty, a movable high row) becomes a job for it, once per key (workItems). */
async function workEvents(nowMs) {
  if (!every('work', WORK_EVERY_MIN, nowMs)) return;
  const active = [...jobs('queued'), ...jobs('running')];
  const busy = new Set(active.flatMap((j) => [...workIds(j.reason), ...String(j.reason).split(/[\s+]+/)]));
  const queued = active.filter((j) => j.routine === SHIFT && j.status === 'queued').length;
  for (const x of workPick({ items: await workOffer({ busy, nowMs }), queued, seen: (k) => !firstTime(`work:${k}`) })) {
    const id = enqueue({ routine: SHIFT, reason: `${x.reason} @${areaTag(x.text)}`, priority: x.priority }, nowMs);
    log(`work: ${x.key} -> ${SHIFT} (job #${id})`);
  }
}

export const GIT_EVERY_MIN = 5; export const GITHUB_EVERY_MIN = 10;
const sh = (bin, args, timeout = 60e3) => {
  const r = spawnSync(bin, args, { cwd: ROOT, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error((r.stderr || r.error?.message || `${bin} exit ${r.status}`).trim().slice(0, 200));
  return r.stdout.trim();
};
const GIT = () => process.env.ARCHESTACK_GIT ?? 'git-archestack';
const GH = () => process.env.ARCHESTACK_GH ?? 'gh-archestack';
const every = (name, min, nowMs) => { if (nowMs - Number(cursor(`every:${name}`) ?? 0) < min * 60e3) return false; cursor(`every:${name}`, nowMs); return true; };

/**
 * Pure: keep the shared checkout's code on merged main (2026-11-29: it sat on the merged branch of #1502, so a merged fix to lead.mjs
 * or this file was not what ran). 'ff' on main behind origin/main; 'checkout-main' on a branch whose tip is already merged into
 * origin/main and is not on its first-parent line (a merged PR branch, not a fresh branch a session just cut); else 'stay'.
 * Never with tracked changes: a session is working there.
 */
export function liveSync({ branch, dirty, tip, head, onMain, firstParent }) {
  if (dirty || !onMain || tip === head) return 'stay';
  if (branch === 'main') return 'ff';
  return firstParent ? 'stay' : 'checkout-main';
}
/** origin/main as a channel: fetch, then a new inbox line or answer of the owner's since the last read is a job for a shift. */
async function gitEvents(nowMs) {
  if (!every('git', GIT_EVERY_MIN, nowMs)) return;
  await tracked('git', async () => {
    sh(GIT(), ['fetch', '-q', 'origin']);
    const head = sh(GIT(), ['rev-parse', 'origin/main']);
    const prev = cursor('git:main');
    if (prev && prev !== head) {
      for (const reason of docEvents(sh(GIT(), ['diff', prev, head, '--', 'agent-team/inbox.md', 'HUMAN-TASKS.md']))) {
        const id = enqueue({ routine: SHIFT, reason: `${reason} @owner`, priority: 1 }, nowMs); log(`event: ${reason} -> ${SHIFT} (job #${id})`);
      }
    }
    cursor('git:main', head);
    // the live code (this loop, lead.mjs, the gate's quality scripts) runs from this checkout: keep it on merged main (liveSync)
    const tip = sh(GIT(), ['rev-parse', 'HEAD']);
    const s = { branch: sh(GIT(), ['rev-parse', '--abbrev-ref', 'HEAD']), dirty: sh(GIT(), ['status', '--porcelain', '--untracked-files=no']) !== '', tip, head,
      onMain: spawnSync(GIT(), ['merge-base', '--is-ancestor', tip, head], { cwd: ROOT, stdio: 'ignore', timeout: 30e3 }).status === 0,
      firstParent: sh(GIT(), ['rev-list', '--first-parent', '-300', head]).split('\n').includes(tip) };
    const act = liveSync(s);
    if (act !== 'stay') {
      try { if (act === 'checkout-main') sh(GIT(), ['checkout', '-q', 'main']); sh(GIT(), ['merge', '-q', '--ff-only', 'origin/main']); log(`live code: ${s.branch} ${tip.slice(0, 7)} -> main ${head.slice(0, 7)} (${act})`); } catch (e) { log(`live code: ${act} failed: ${e.message}`); }
    }
    return { main: head.slice(0, 7) };
  }).catch((e) => log(`git: ${e.message}`));
}
/** GitHub, the runners and the twice-daily refresh as channels: three cheap API reads every GITHUB_EVERY_MIN. */
async function githubChannels(nowMs) {
  if (!every('github', GITHUB_EVERY_MIN, nowMs)) return;
  await tracked('github', async () => ({ coreRemaining: Number(sh(GH(), ['api', 'rate_limit', '--jq', '.resources.core.remaining'], 30e3)) })).catch((e) => log(`github: ${e.message}`));
  await tracked('runners', async () => {
    const off = sh(GH(), ['api', 'repos/your-org/ops/actions/runners', '--jq', '[.runners[] | select(.status != "online") | .name] | join(", ")'], 30e3);
    if (off) throw new Error(`offline: ${off} (every PR waits on CI; docs/runbooks/self-hosted-runner.md)`);
    return { online: true };
  }).catch((e) => log(`runners: ${e.message}`));
  try {
    const at = sh(GH(), ['api', 'repos/your-org/ops/actions/workflows/refresh.yml/runs?status=success&per_page=1', '--jq', '.workflow_runs[0].updated_at'], 30e3);
    if (at) note('refresh', { ok: true, at: new Date(at).toISOString(), detail: 'last successful refresh.yml run' }, nowMs);
  } catch (e) { log(`refresh: ${e.message}`); }
}

// ---- the real limits (no percentage budget) ----
/** The seat's limit message in a session's log (read by agent-team-pace.mjs --limit-log, the gate's own reader) -> { until, kind } or null. */
function limitFromLog(file) {
  // the pace script reads the newest log of a folder: give it a folder that holds only this session's log (its mtime kept: the reset is read against it)
  const dir = join(TICK_DIR(), 'limit-check');
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  cpSync(file, join(dir, 'session.log'), { preserveTimestamps: true });
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/agent-team-pace.mjs'), '--limit-log', dir], { encoding: 'utf8', timeout: 20e3 });
  const m = /^REST seat limit: (.+?) limit hit, resets (\S+)Z/.exec(r.stdout ?? '');
  return m ? { until: Date.parse(`${m[2]}:00Z`), kind: m[1] } : null;
}
/** The usage card as a model call last read it: "REST ..." only when a window is full and not reset (past it the seat bills extra usage). */
function seatLine() {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/agent-team-pace.mjs'), '--seat', join(process.env.AGENT_TEAM_RUNNER ?? join(homedir(), '.cache/archestack-hq-runner'), 'runs')], { encoding: 'utf8', timeout: 20e3 });
  return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

function tickCall(r, extra, timeout, env = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [join(Q, 'tick.mjs'), r.id, ...r.args, ...extra], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let out = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => { c.kill('SIGTERM'); log(`tick ${r.id} ${extra[0]}: killed after ${timeout / 1000} s`); }, timeout);
    c.on('close', (code) => { clearTimeout(t); if (code) log(`tick ${r.id} ${extra[0]}: exit ${code} ${out.trim().slice(-300)}`); resolve(out); });
  });
}
const lineOf = (out, word) => out.split('\n').find((l) => l.startsWith(`${word} `) || l === word) ?? null;

const ended = []; // jobs whose session ended in this tick (planOne fills it, leadStep reads and empties it)
const json = (name, d) => { try { return JSON.parse(cursor(name) ?? 'null') ?? d; } catch { return d; } };

/**
 * The lead's part of a tick, no model. Outcomes and stuck signals are recomputed when a run was reported, a job ended or
 * LEAD_SIGNALS_MIN passed; the lead session is owed only when leadTrigger says the picture changed (or the backstop, twice a day,
 * while something is still stuck). A shift that moved something while assignments remain is followed by the next one at once.
 */
async function leadStep(fresh, nowMs, registered = true) {
  const done = ended.splice(0);
  const counted = fresh.filter((r) => ![LEAD, 'archestack-supervisor'].includes(r.agent)).length;
  if (counted) cursor('lead:runs', Number(cursor('lead:runs') ?? 0) + counted);
  if (!offline() && every('lead-prs', LEAD_PRS_MIN, nowMs)) cursor('lead:prs', JSON.stringify(greenPrs().filter((x) => x.green && !x.draft)));
  if (!fresh.length && !done.length && !every('lead-signals', LEAD_SIGNALS_MIN, nowMs)) return;
  const st = await gather({ prs: json('lead:prs', []), nowMs });
  // one producer per assignment (localEvents, once per take): the flow path that enqueued an open assignment a second time is gone
  const sigs = signals(st, nowMs);
  if (registered) selfRepair(st, sigs, nowMs);
  cursor('lead:signals', JSON.stringify(sigs.slice(0, 12).map((x) => ({ kind: x.kind, key: x.key, text: String(x.evidence).slice(0, 200) }))));
  cursor('lead:outcome', JSON.stringify(outcomeTable(st.runs, nowMs)));
  const last = json('lead:last', null);
  // not steady yet (lead.mjs steady): the lead reviews every 3 h any window with a finished run; steady: only on a changed picture or the backstop
  const calm = steady(st.runs, sigs, nowMs); cursor('lead:steady', JSON.stringify(calm));
  let t = leadTrigger({ signals: sigs, last, runsSince: Number(cursor('lead:runs') ?? 0), nowMs, tight: !calm.ok });
  if (!t.fire && sigs.length && nowMs - (last?.at ?? 0) >= LEAD_BACKSTOP_H * 36e5) t = { ...t, fire: true, why: `backstop, still stuck: ${sigs.slice(0, 2).map((x) => x.key).join(', ')}` };
  if (!t.fire || !registered) return;
  const id = enqueue({ routine: LEAD, reason: `lead ${t.why}`, priority: 1 }, nowMs);
  cursor('lead:last', JSON.stringify({ hash: t.hash, keys: sigs.map((x) => x.key), at: nowMs })); cursor('lead:runs', 0);
  log(`event: ${t.why} -> ${LEAD} (job #${id})`);
}

/**
 * What the machine repairs without waiting for anyone to notice (the owner 2026-11-29: "I should not be the one catching these"), no model:
 * an escalated redo nobody owns becomes a shift assignment (lead.mjs orphans), a money-plan milestone that is behind becomes one
 * (lead.mjs moneyWork), a money idea moves vet -> build -> kill check (lead.mjs ideaWork), and a gate that keeps starting shifts that move
 * nothing becomes a redo item for a shift to fix in code (a GATE signal; quality.mjs redo add dedups on the signature).
 */
function selfRepair(st, sigs, nowMs) {
  if (process.env.COORD_DRY) return;
  for (const o of orphans({ redo: st.redo, items: st.assignments, nowMs })) {
    try { const id = assignAdd({ to: 'shift', item: o.item, brief: o.brief, priority: 2, expect: o.expect }); log(`self-repair: ${o.item} escalated with no owner -> ${id}`); } catch (e) { log(`self-repair: ${o.item} not adopted: ${e.message}`); }
  }
  for (const w of moneyWork({ money: st.money, items: st.assignments, nowMs })) {
    try { const id = assignAdd({ to: 'shift', item: w.item, brief: w.brief, priority: 2, expect: w.expect, check: w.check }); log(`self-repair: ${w.item} behind -> ${id}`); } catch (e) { log(`self-repair: ${w.item} not assigned: ${e.message}`); }
  }
  // money ideas: a filed idea is vetted by another session, a pass becomes a build with a kill check, a missed check kills it
  const work = ideaWork({ ideas: foldIdeas(st.ideas ?? [], st.assignments), items: st.assignments, nowMs });
  for (const w of work.assign) {
    try { const id = assignAdd({ to: 'shift', item: w.item, brief: w.brief, priority: 2, expect: w.expect, check: w.check, force: true }); log(`self-repair: ${w.item} -> ${id}`); } catch (e) { log(`self-repair: ${w.item} not assigned: ${e.message}`); }
  }
  for (const k of work.kill) {
    try { ideaRecord('kill', k.id, { why: k.why }); log(`self-repair: idea ${k.id} killed: ${k.why}`); } catch (e) { log(`self-repair: idea ${k.id} not killed: ${e.message}`); }
  }
  for (const s of sigs.filter((x) => x.kind === 'GATE')) {
    const r = spawnSync(process.execPath, [join(Q, 'quality.mjs'), 'redo', 'add', '--to', 'shift', '--kind', 'script', '--sig', s.key, '--found', s.evidence.slice(0, 300), '--evidence', 'lead.mjs gateLeaks',
      '--fix', 'add a failing case to scripts/quality/selftest.mjs from the GO lines in prechecks.jsonl, then fix lead.mjs actionable/heldIds so that reason no longer opens a slot'], { encoding: 'utf8', timeout: 30_000 });
    log(`self-repair: ${s.key} -> redo (${(r.stdout || r.stderr || '').trim().split('\n')[0].slice(0, 80)})`);
  }
}

/**
 * Pure: a session transcript (jsonl) -> { reported, last }. `reported`: one of its tool results is the gate's report line ("logged (cloud:"),
 * `last`: its last text to the reader. 2026-11-30: three lead sessions in a row ran out of budget, the guard refused their reports, and
 * each one's diagnosis (box offline, the probe loop, the fix half written) died with it; the next lead found it all again from nothing.
 */
export function sessionEnd(text = '') {
  let reported = false; let last = '';
  for (const line of String(text).split('\n')) {
    if (!line) continue;
    let j; try { j = JSON.parse(line); } catch { continue; }
    for (const c of Array.isArray(j.message?.content) ? j.message.content : []) {
      if (j.type === 'assistant' && c.type === 'text' && c.text?.trim()) last = c.text.trim();
      if (j.type === 'user' && c.type === 'tool_result' && !c.is_error) {
        const out = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x) => x.text ?? '').join('\n');
        if (/^logged \(cloud:/m.test(out)) reported = true;
      }
    }
  }
  return { reported, last };
}
// the routines that report through the gate (the supervisor writes its own report with `quality.mjs runfile`)
const UNREPORTED_AS = { 'archestack-lead': 'lead', 'archestack-autopilot-20m': 'shift', 'archestack-studio': 'shift' };
/** A session that ended without its report: its last words become the run report (marked unreported), so the next run starts from them. -> true when recorded. */
function recordUnreported(j, routineId) {
  if (!j.session || !UNREPORTED_AS[routineId]) return false;
  const base = join(homedir(), '.claude/projects');
  let text = null;
  try { for (const d of readdirSync(base)) { const f = join(base, d, `${j.session}.jsonl`); if (existsSync(f)) { text = readFileSync(f, 'utf8'); break; } } } catch { return false; }
  if (text === null) return false;
  const { reported, last } = sessionEnd(text);
  if (reported) return false;
  const as = UNREPORTED_AS[routineId]; const role = routineId === 'archestack-studio' ? 'studio' : as;
  const words = last.replace(/\s+/g, ' ').slice(0, 480) || 'no text';
  const did = `found: job #${j.id} ended with no report (budget, guard or crash) · did: unreported, its last words: ${words}`;
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/quality/quality.mjs'), 'run', '--run-id', `${as}@job${j.id}`,
    '--routine', as, '--who', `${role} unreported`, '--item', String(j.reason).slice(0, 80), '--did', did],
  { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  log(`job #${j.id} ${routineId}: ended with no report, its last words recorded as run ${as}@job${j.id}${r.status === 0 ? '' : ` (failed: ${(r.stderr || '').trim().slice(0, 80)})`}`);
  return r.status === 0;
}

/** Step 1: plan one routine. Its due slot becomes a job; its ended sessions close their jobs (a limit death goes back to the queue). */
async function planOne(r, dry, nowMs) {
  const out = await tickCall(r, ['--plan', ...(dry ? ['--dry'] : [])], PLAN_TIMEOUT_MS);
  const line = lineOf(out, 'PLAN');
  if (!line) { log(`plan ${r.id}: no PLAN line (${out.trim().slice(-200)})`); return null; }
  const plan = JSON.parse(line.slice(5));
  if (dry) return plan;
  // the owner 2026-11-29: a shift starts only for named work (workEvents), never for the clock: its slot is consumed and owes nothing
  if (plan.slot && r.id === SHIFT) log(`plan ${r.id}: slot ${plan.slot} owes no job (shifts start for named work only)`);
  else if (plan.slot) { const id = enqueue({ routine: r.id, reason: `slot ${plan.slot.slice(11)}`, priority: PRIORITY[r.id] ?? 2 }, nowMs); log(`plan ${r.id}: slot ${plan.slot} owed (job #${id})`); }
  for (const j of jobs('running').filter((x) => x.routine === r.id)) {
    const run = plan.runs.find((x) => x.sessionId === j.session);
    if (run?.status === 'running') continue;
    let lim = null;
    if (run?.status === 'done') { try { const t = readFileSync(run.log, 'utf8'); if (t.length < 600 && /You.ve hit your .*limit/.test(t)) lim = limitFromLog(run.log) ?? { until: nowMs + 36e5, kind: 'usage' }; } catch { /* no log */ } }
    if (lim) { noteLimit(lim.until, { routine: r.id, kind: lim.kind }); log(`job #${j.id} ${r.id}: ended on the ${lim.kind} limit, back to the queue until ${new Date(lim.until).toISOString()}`); }
    const silent = !lim && run?.status === 'done' && recordUnreported(j, r.id);
    finish(j.id, lim ? { limitUntil: lim.until } : { result: silent ? 'unreported' : run?.status ?? 'lost' }, run?.endedAt ? Date.parse(run.endedAt) : nowMs);
    if (!lim && (run?.status ?? 'lost') !== 'done') release(j, `ended ${run?.status ?? 'lost'}`);
    if (!lim) endJob(j, (run?.status ?? 'lost') !== 'done');
    if (!lim) ended.push({ id: j.id, routine: r.id, started_at: j.started_at });
    if (!lim) log(`job #${j.id} ${r.id}: ${run?.status ?? 'lost (no run record)'}`);
  }
  return plan;
}

/** Push the live flow to the web board (ops.archestack.com /api/agents; KV keeps the newest copy). A changed flow at most every 5 min, a heartbeat every 10: the free KV plan has 1,000 writes a day. */
export const PUSH_CHANGED_MIN = 5; export const PUSH_BEAT_MIN = 10;
async function pushBoard(f, nowMs) {
  const envText = existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : '';
  const val = (k) => process.env[k] ?? new RegExp(`^${k}=["']?([^"'\\n]+)`, 'm').exec(envText)?.[1] ?? '';
  const url = val('OPS_BOARD_URL'); const password = val('OPS_BOARD_PASSWORD');
  if (!url || !password) return;
  const shape = createHash('sha256').update(JSON.stringify({ ...f, at: 0, beat: 0, channels: f.channels.map((c) => ({ ...c, ageMin: 0 })) })).digest('hex');
  const since = (nowMs - Number(cursor('board:pushed') ?? 0)) / 60e3;
  if (since < PUSH_CHANGED_MIN || (since < PUSH_BEAT_MIN && shape === cursor('board:shape'))) return;
  cursor('board:pushed', nowMs);
  await tracked('board', async () => {
    const res = await fetch(new URL('/api/agents', url), { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`mac:${password}`).toString('base64')}`, 'Content-Type': 'application/json', 'X-Ops': '1' }, body: JSON.stringify(f), signal: AbortSignal.timeout(15e3) });
    if (!res.ok) throw new Error(`/api/agents ${res.status} ${(await res.text()).slice(0, 120)}`);
    cursor('board:shape', shape);
    return { pushed: true };
  }).catch((e) => log(`board push: ${e.message}`));
}

/** Each ended session's conversation to the board once (POST /api/session, KV keeps it 14 days), at most SESSION_PUSHES a tick. */
export const SESSION_PUSHES = 6;
async function pushSessions() {
  const envText = existsSync(join(ROOT, '.env')) ? readFileSync(join(ROOT, '.env'), 'utf8') : '';
  const val = (k) => process.env[k] ?? new RegExp(`^${k}=["']?([^"'\\n]+)`, 'm').exec(envText)?.[1] ?? '';
  const url = val('OPS_BOARD_URL'); const password = val('OPS_BOARD_PASSWORD');
  if (!url || !password) return;
  for (const id of toPush().slice(0, SESSION_PUSHES)) {
    const d = boardDetail(id);
    if (!d) { cursor(`board:session:${id}`, 'gone'); continue; }
    const res = await fetch(new URL('/api/session', url), { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`mac:${password}`).toString('base64')}`, 'Content-Type': 'application/json', 'X-Ops': '1' }, body: JSON.stringify(d), signal: AbortSignal.timeout(15e3) }).catch((e) => ({ ok: false, status: e.message }));
    if (!res.ok) { log(`session push ${id.slice(0, 8)}: ${res.status}`); return; } // the next tick tries again
    cursor(`board:session:${id}`, new Date().toISOString());
  }
}

/** One coordinator tick. */
export async function dispatch({ dry = false, nowMs = Date.now() } = {}) {
  // the lead joins the table once the registry (agents.mjs, Tier B) gives it a reviewer: this file may merge before that entry does
  const routines = [...routinesFrom(readFileSync(join(Q, 'install-ticks.sh'), 'utf8')), ...(reviewerOf(LEAD) ? [LEAD_ROUTINE] : [])];
  assertIndependent(undefined, routines.map((r) => r.id)); // a routine with no reviewer never starts
  const step = async (name, fn) => { try { return await fn(); } catch (e) { log(`${name} failed: ${e.message}`); return null; } };
  // one after the other: the plans share the health probe's throttle file and hq.db
  const plans = {};
  for (const r of routines) plans[r.id] = await step(`plan ${r.id}`, () => planOne(r, dry, nowMs));
  const stopped = existsSync(join(STATE, 'STOP')) || Object.values(plans).some((p) => p?.paused);
  if (!dry && !stopped) {
    await step('events', () => localEvents(nowMs));
    await step('work', () => workEvents(nowMs));
    if (!offline()) { await step('git', () => gitEvents(nowMs)); await step('github', () => githubChannels(nowMs)); }
    const fresh = (await step('run log', () => importRunRows())) ?? [];
    await step('qa handoff', () => { for (const q of qaHandoff(fresh)) { const id = enqueue({ routine: q.routine, reason: q.reason, priority: 2 }, nowMs); log(`qa handoff: ${q.reason} -> ${q.routine} (job #${id})`); } });
    await step('lead', () => leadStep(fresh, nowMs, routines.some((r) => r.id === LEAD)));
    // the public engine repo (ADR 0014): every 6 h, from this clone (main), rewritten and scanned; a leak or syntax finding commits nothing
    if (!offline()) await step('public sync', () => publicSync(nowMs));
    // the running sessions' conversations into hq.db (sessions.mjs), at most every 5 min: a transcript is read whole
    await step('sessions', () => { if (nowMs - Number(cursor('sessions:refreshed') ?? 0) >= 5 * 60e3) { refreshRunning(); cursor('sessions:refreshed', nowMs); } });
  } else ended.length = 0;
  let started = []; let deferred = [];
  const limit = limitUntil(nowMs);
  const envPath = join(ROOT, '.env');
  const readBudget = () => dailySessions({ envText: existsSync(envPath) ? readFileSync(envPath, 'utf8') : '', nowMs });
  const budget = readBudget();
  const all = dueJobs(nowMs).filter((j) => routines.some((r) => r.id === j.routine));
  if (stopped) deferred = all.map((job) => ({ job, why: 'HQ is paused (STOP file or HQ_PAUSED)' }));
  else if (limit) deferred = all.map((job) => ({ job, why: `usage limit until ${new Date(limit).toISOString().slice(0, 16)}Z` }));
  else {
    const held = all.map((job) => ({ job, why: gathering(job, nowMs) })).filter((x) => x.why);
    let due = all.filter((j) => !held.some((h) => h.job.id === j.id));
    // the daily budget holds paced work; urgent work (tick-lib isUrgent) goes on with its own allowance (hqdb dailySessions urgent)
    if (budget.why && due.some((j) => isUrgent(j.reason)) && !dailySessions({ envText: existsSync(envPath) ? readFileSync(envPath, 'utf8') : '', nowMs, urgent: true }).why) {
      deferred = due.filter((j) => !isUrgent(j.reason)).map((job) => ({ job, why: budget.why }));
      due = due.filter((j) => isUrgent(j.reason));
    } else if (budget.why) { deferred = due.map((job) => ({ job, why: budget.why })); due = []; }
    const seat = due.length ? seatLine() : '';
    if (seat) cursor('coordinator:seat', `${seat} (measured, shown; only a full window stops starts)`);
    if (!due.length) { /* nothing may start: every job is gathering or waits on the budget */ }
    else if (seat.startsWith('REST')) deferred.push(...due.map((job) => ({ job, why: `seat window full: ${seat.slice(5, 80)}` })));
    else {
      const byId = Object.fromEntries(routines.map((r) => [r.id, r]));
      let picked; ({ start: started, deferred: picked } = pick(due, jobs('running'), { maxOf: (id) => byId[id]?.max ?? 1, maxStarts: 1 }));
      deferred.push(...picked);
      await Promise.all(started.map(async (j) => {
        if (dry) { console.log(`would start job #${j.id} ${j.routine} (priority ${j.priority}): ${j.reason}`); return; }
        // HQ_JOB_REASON reaches the shift's gate (precheck): a job owed for a slot alone starts no session when nothing is actionable
        const out = await tickCall(byId[j.routine], ['--job', String(j.id), '--reason', jobText(j)], START_TIMEOUT_MS, { HQ_JOB_REASON: j.reason });
        const st = lineOf(out, 'STARTED');
        if (st) { begin(j.id, JSON.parse(st.slice(8)).sessionId); log(`start job #${j.id} ${j.routine} (priority ${j.priority}): ${j.reason}`); return; }
        const full = lineOf(out, 'FULL') ?? lineOf(out, 'PAUSED') ?? lineOf(out, 'SESSION_WAIT');
        if (full) { deferred.push({ job: j, why: full }); return; }
        const gated = lineOf(out, 'GATED');
        // Two gate answers keep the job owed (a slot was simply lost here before): every shift slot is taken (also by a session the owner started),
        // or the gate read the seat's limit message, which becomes the one limit state of every routine.
        const seatStop = /^GATED STOP seat limit: (.+?) limit hit, resets (\S+)Z/.exec(gated ?? '');
        if (seatStop) { noteLimit(Date.parse(`${seatStop[2]}:00Z`), { routine: j.routine, kind: seatStop[1] }); defer(j.id, Date.parse(`${seatStop[2]}:00Z`), `usage limit, retry after ${seatStop[2]}Z`); log(`job #${j.id} ${j.routine}: the gate read the ${seatStop[1]} limit, owed until ${seatStop[2]}Z`); return; }
        if (/^GATED FULL\b/.test(gated ?? '')) { defer(j.id, Date.now() + FULL_RETRY_MIN * 60e3, `the gate's slots are full: ${gated.slice(6, 80)}`); log(`job #${j.id} ${j.routine}: ${gated.slice(6, 80)}, tried again in ${FULL_RETRY_MIN} min`); return; }
        // The gate said there is no work (IDLE), no room (FULL) or stop: the job is answered with no model, as a slot was before.
        finish(j.id, { result: `idle: ${gated ? gated.slice(6, 160) : `no answer from the tick (${out.trim().slice(-120)})`}` });
        if (!gated) release(j, 'no answer from the tick');
        log(`job #${j.id} ${j.routine}: gate said ${gated ? gated.slice(6, 120) : 'nothing'}, no session`);
      }));
    }
    deferred.push(...held);
  }
  // owed but not yet due (a retry after the limit's reset): shown with its reason too
  for (const job of jobs('queued')) if (job.not_before && Date.parse(job.not_before) > nowMs) deferred.push({ job, why: job.note ?? `not before ${job.not_before.slice(0, 16)}Z` });
  if (dry) { console.log(JSON.stringify({ limit, dailySessions: budget, plans, deferred: deferred.map((d) => [d.job.id, d.job.routine, d.why]) })); return { started, deferred }; }
  await step('board', async () => {
    const latestBudget = readBudget();
    cursor('coordinator:daily-sessions', latestBudget.why ?? (latestBudget.used + '/' + latestBudget.max + ' used · start window open (UTC+7)'));
    cursor('coordinator:deferred', JSON.stringify(Object.fromEntries(deferred.map((d) => [d.job.id, d.why]))));
    mirrorClaims();
    cursor('coordinator:beat', Date.now());
    const down = newlyDown(nowMs);
    if (down.length) {
      const text = `channel failing 30+ min: ${down.map((s) => `${s.name} (${s.fails}x: ${String(s.last_error).slice(0, 80)})`).join('; ')}`;
      log(`alert: ${text}`);
      if (!offline()) spawnSync('osascript', ['-e', `display notification ${JSON.stringify(text.slice(0, 160))} with title "Archestack agents"`], { timeout: 10e3 });
    }
    if (every('prune', 24 * 60, nowMs)) prune();
    // E4 backstop: the model-free digest when the supervisor's did not go out by 21:00 (R-20261130-8).
    // Its outcome goes to the coordinator log: on 12-03 auto posted nothing from 14:00Z to 16:35Z (GitHub network errors) and the failure left no trace (R-20261203-19).
    if (!offline() && every('eod-auto', 30, nowMs)) {
      const r = spawnSync('node', [join(Q, 'eod.mjs'), 'auto'], { encoding: 'utf8', timeout: 90e3 });
      if (r.status !== 0) log(`eod auto failed (${r.error ? r.error.message : `exit ${r.status}`}): ${String(r.stderr ?? '').trim().slice(0, 300)}`);
      else if (r.stdout?.trim()) log(String(r.stdout).trim().slice(0, 200));
    }
    if (!offline()) await pushBoard({ ...flow(snapshot(Date.now())), sessions: (() => { try { return boardList(); } catch { return []; } })() }, nowMs);
    if (!offline()) await pushSessions();
  });
  return { started, deferred };
}

/** mtime fingerprint of the code a running loop holds in memory: when a merge changes it, the loop exits and launchd starts the new code. */
export function codeStamp(dir = Q) {
  let files = []; try { files = readdirSync(dir).filter((f) => /\.(mjs|sh)$/.test(f)).sort(); } catch { /* no folder */ }
  return files.map((f) => { try { return `${f}:${statSync(join(dir, f)).mtimeMs}`; } catch { return f; } }).join('|');
}

/** The always-on loop: one dispatch after the other, LOOP_MS apart; a failed tick is logged and the loop goes on. No model is ever called here. */
export async function loop({ everyMs = LOOP_MS, ticks = Infinity, tick = dispatch, stamp = codeStamp, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const started = stamp();
  for (let i = 0; i < ticks; i++) {
    const t = Date.now();
    try { await tick(); } catch (err) { log(`tick failed: ${err.message}`); }
    if (stamp() !== started) { log('coordinator code changed: exiting, launchd starts the new code'); return 'restart'; }
    await sleep(Math.max(1000, everyMs - (Date.now() - t)));
  }
  return 'done';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  if (a.includes('--loop')) { log(`coordinator loop started (pid ${process.pid}, a tick every ${LOOP_MS / 1000} s, no model)`); await loop(); }
  else if (a.includes('--once')) await dispatch({ dry: a.includes('--dry') });
  else { console.error('usage: coordinator.mjs --loop | --once [--dry]'); process.exit(2); }
}
