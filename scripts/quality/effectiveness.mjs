#!/usr/bin/env node
// Effectiveness of the agents, measured without a model (the owner 2026-11-20: agents evaluate, fix and evolve themselves every 12 h).
// A pass rate says a run followed its rubric; it does not say the run was worth its session. This measures outcome against effort
// (sessions, minutes, real tokens per session, no-op share, stale backlog, prompt weight, tick errors) from sources the graded
// agents do not write: the tick's own run records, Claude Code's transcripts, TASKS.md, the tick logs. FLAG lines are what the 12 h
// review (review.mjs) turns into redo items; `proposal check` keeps or reverts a self-change on these numbers (eff_* metrics).
//   report [--hours 12] [--record]   measure and print; --record appends the snapshot to effectiveness.jsonl in the state folder
//   audit [--days 7]                 the check of the cycle itself: reviews run, flags that survived, the evolve job's own token share
//   digest                           the lines the owner must see (at most 6; prints nothing when there is nothing to decide)
// Tier B (config/protected.json): the grader; changes arrive as patches the owner applies.
/* global Buffer */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, readJsonl, ROOT, writeState } from './lib.mjs';
import { drift as protectedDrift, proposals, wiring } from './protected-lib.mjs';
import { projectDir, transcriptUsage } from '../usage-lib.mjs';
import { boardText } from '../board-text.mjs';

export const EVOLVE_EVERY_H = 12;
// A breach is a FLAG: the review opens an item for it (Tier A cause) or puts it in the owner's digest (Tier B cause).
export const LIMITS = { probeStaleMin: 30, expectWindowH: 24, expectMinRuns: 6, eodLateHour: 21, noopShare: 0.4, minSessions: 4, failedSessions: 1, sessionMin: { shift: 170, supervisor: 50, scout: 30 }, promptKb: 45, tickErrors: 4, staleClaimDays: 2, staleClaims: 3, patchH: 48, evolveCostShare: 0.15, sameFlagCycles: 3 };
// The ticks start claude with the shared checkout as cwd, so the transcripts sit under its project folder, also when this runs in a worktree.
const MAIN = ROOT.replace(/\/\.claude\/worktrees\/.*$/, '');
const TICK_DIR = process.env.TICK_STATE ?? join(homedir(), '.local/state/archestack-hq/tick');
const ROUTINE = { 'archestack-autopilot-20m': 'shift', 'archestack-supervisor': 'supervisor', 'archestack-scout': 'scout' };
// What a session reads before it works (token economy): the repo instructions, the procedure files, its routine prompt.
const PROMPT_FILES = {
  'archestack-autopilot-20m': ['CLAUDE.md', 'agent-team/rules.md', 'agent-team/shift.md', 'agent-team/roles.md', 'agent-team/routines/archestack-autopilot-20m.md', 'EXPECTATIONS.md'],
  'archestack-supervisor': ['CLAUDE.md', 'agent-team/supervisor.md', 'agent-team/quality.md', 'agent-team/routines/archestack-supervisor.md', 'EXPECTATIONS.md'],
  'archestack-scout': ['CLAUDE.md', 'agent-team/routines/archestack-scout.md', 'EXPECTATIONS.md'],
};
// Work signals in a transcript: a session that did none of these changed nothing (a no-op session).
const WORK_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const WORK_BASH = /\b(commit|push)\b|\bpr\s+(create|merge)\b|quality\.mjs\s+(grade|redo|lesson|proposal)|effectiveness\.mjs\s+report\s+--record|agent-team-gate\.sh\s+(report|deploy)/;

const kb = (s) => Math.round(Buffer.byteLength(s) / 102.4) / 10;
const read = (root, f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
const ageDays = (ymd, now) => (now - Date.parse(`${ymd}T00:00:00Z`)) / 864e5;

/** Sessions the tick started inside [now - hours, now]: its own record, then each session's transcript. */
export function sessionsIn(nowMs, hours, { tickDir = TICK_DIR, projects = projectDir(MAIN) } = {}) {
  const since = nowMs - hours * 36e5;
  const out = [];
  for (const f of existsSync(tickDir) ? readdirSync(tickDir) : []) {
    if (!f.endsWith('.json')) continue;
    let j;
    try {
      j = JSON.parse(readFileSync(join(tickDir, f), 'utf8'));
    } catch {
      continue;
    }
    const id = f.replace(/\.json$/, '');
    for (const r of j.runs ?? []) {
      const start = Date.parse(r.startedAt);
      if (!(start >= since && start <= nowMs)) continue;
      const end = r.endedAt ? Date.parse(r.endedAt) : r.status === 'running' ? nowMs : start;
      const u = r.sessionId ? transcriptUsage(join(projects, `${r.sessionId}.jsonl`)) : null;
      const worked = u ? WORK_TOOLS.some((t) => u.tools[t]) || u.bash.some((c) => WORK_BASH.test(c)) : null;
      out.push({ routine: id, kind: ROUTINE[id] ?? id, status: r.status, minutes: (end - start) / 6e4, tokens: u?.weighted ?? null, turns: u?.turns ?? null, noop: u && r.status !== 'running' ? !worked : null });
    }
  }
  return out;
}

/** Tick-log lines of failure inside the window (kills, watchdog failures, a gate that printed no verdict). Written by tick.mjs, not by an agent. */
export function tickErrors(nowMs, hours, tickDir = TICK_DIR) {
  const since = nowMs - hours * 36e5;
  let n = 0;
  for (const f of existsSync(tickDir) ? readdirSync(tickDir) : []) {
    if (!f.endsWith('.log') || f.endsWith('.launchd.log')) continue;
    for (const l of readFileSync(join(tickDir, f), 'utf8').split('\n')) {
      const m = l.match(/^\[(\S+)\]\s+(.*)$/);
      if (m && Date.parse(m[1]) >= since && Date.parse(m[1]) <= nowMs && /killed|watchdog failed|\(no verdict line\)|ERROR/.test(m[2])) n++;
    }
  }
  return n;
}

/** Claimed tasks (`[~]`) whose `started:` date is older than the protocol allows (TASKS.md 0.1: stale after 2 days). */
export function staleClaims(tasksText, nowMs) {
  const rows = tasksText.split('\n').filter((l) => /^- \[~\] \*\*/.test(l));
  // A claim is stale when its newest dated note (not `started:`) is old: a row with progress today is not abandoned, and a standing duty
  // (T-248 "standing", T-256 run by a schedule.yaml duty) never is (R-20261123-6). Dates after now (check dates) do not count as activity.
  const stale = rows.filter((l) => {
    if (/\bstanding\b|agent-team\/schedule\.yaml/.test(l)) return false;
    const ds = [...l.matchAll(/\d{4}-\d{2}-\d{2}/g)].map((m) => m[0]).filter((d) => ageDays(d, nowMs) >= 0);
    const d = /started:\s*(\d{4}-\d{2}-\d{2})/.exec(l)?.[1] ? ds.sort().at(-1) : null;
    return d && ageDays(d, nowMs) > LIMITS.staleClaimDays;
  });
  return { claimed: rows.length, stale: stale.length, ids: stale.map((l) => /\*\*(T-\d+|N-\d+)/.exec(l)?.[1]).filter(Boolean) };
}


/** Expectations (EXPECTATIONS.md): which ids exist, which runs cited them in their DID's `Advanced:` line, probe freshness, digest days. */
export function expectations(nowMs, root, { runs = readJsonl('runs.jsonl'), probes = readJsonl('health-probe.jsonl'), eod = readJsonl('eod.jsonl'), reviews = readJsonl('reviews.jsonl') } = {}) {
  const ids = [...read(root, 'EXPECTATIONS.md').matchAll(/^## (E\d+) .*<!-- cadence: (daily|weekly|none) -->/gm)].map((m) => ({ id: m[1], cadence: m[2] }));
  const working = (r) => r.routine !== 'supervisor' && r.result !== 'no-change';
  let eodDaysOk = () => false; // set below once the per-day flags are known
  const citedIn = (hours) => {
    const set = new Set();
    // E3 (everyone's work is known: stale claims, per-seat activity) is what the supervisor does each cycle (it grades every seat's runs and hands back stale claims), and its runs never count as working: so its own done run that cites E3 is the claim (R-20261129-6; 43 citations in 7 days, 5 of them the supervisor's)
    const cites = (x) => working(x) || (x.routine === 'supervisor' && x.result === 'done');
    for (const r of runs.filter((x) => cites(x) && Date.parse(x.at) >= nowMs - hours * 36e5 && Date.parse(x.at) <= nowMs)) for (const m of String(r.did ?? '').matchAll(/Advanced:\s*(E\d+(?:\s*,\s*E\d+)*)/gi)) for (const id of m[1].match(/E\d+/g)) if (working(r) || id === 'E3') set.add(id);
    // E4 (the end-of-day digest) is done by the supervisor, whose runs never count as claims: a digest posted inside the window is the proof (R-20261123-5)
    // A digest is judged per local day, never by a sliding 24 h: one that goes out later than yesterday's (15:46Z, then 16:37Z) is still one per day (R-20261130-9, R-20261203-19). The 24 h window therefore cites E4 when neither day flag is raised.
    if (eod.some((x) => Date.parse(x.at) >= nowMs - hours * 36e5 && Date.parse(x.at) <= nowMs) || (hours <= 24 && eodDaysOk())) set.add('E4');
    // E5 (self-evaluation every 12 h) is the supervisor's own evolve cycle, which cannot cite itself (supervisor runs never count): a review cycle logged inside the window is the proof; the audit still flags missing cycles (R-20261202-14)
    if (reviews.some((x) => Date.parse(x.at) >= nowMs - hours * 36e5 && Date.parse(x.at) <= nowMs)) set.add('E5');
    return set;
  };
  const day = (ms) => new Date(ms).toLocaleDateString('en-CA');
  const runDays = new Set(runs.filter(working).map((r) => day(Date.parse(r.at))));
  const sentDays = new Set(eod.map((x) => x.day));
  const yesterday = day(nowMs - 864e5);
  const eodYesterdayMissed = runDays.has(yesterday) && !sentDays.has(yesterday) && eod.length > 0;
  const eodTodayLate = runDays.has(day(nowMs)) && !sentDays.has(day(nowMs)) && new Date(nowMs).getHours() >= LIMITS.eodLateHour && eod.length > 0;
  eodDaysOk = () => !eodYesterdayMissed && !eodTodayLate && (sentDays.has(yesterday) || sentDays.has(day(nowMs)));
  const lastProbe = probes.at(-1);
  return {
    ids, cited24: citedIn(LIMITS.expectWindowH), cited7d: citedIn(168), working24: runs.filter((r) => working(r) && Date.parse(r.at) >= nowMs - 864e5 && Date.parse(r.at) <= nowMs).length,
    probeAgeMin: lastProbe ? Math.round((nowMs - Date.parse(lastProbe.at)) / 6e4) : null, probeFailing: probes.slice(-2).length === 2 && probes.slice(-2).every((x) => !x.ok) ? probes.at(-1).failing : [],
    eodYesterdayMissed, eodTodayLate, eodEver: eod.length > 0,
  };
}

export function measure(nowMs, hours = EVOLVE_EVERY_H, { root = process.env.ARCHESTACK_EFF_ROOT ?? ROOT, extras = {}, expectData, ...src } = {}) {
  const sessions = sessionsIn(nowMs, hours, src);
  const done = sessions.filter((s) => s.status !== 'running');
  const withTok = sessions.filter((s) => s.tokens !== null);
  const sum = (xs, k) => xs.reduce((a, x) => a + (x[k] ?? 0), 0);
  const byKind = {};
  for (const s of sessions) {
    const a = (byKind[s.kind] ??= { sessions: 0, minutes: 0, longest: 0, tokens: 0, failed: 0 });
    a.sessions++;
    a.minutes += s.minutes;
    a.longest = Math.max(a.longest, s.minutes);
    a.tokens += s.tokens ?? 0;
    if (!['done', 'running'].includes(s.status)) a.failed++;
  }
  const judged = done.filter((s) => s.noop !== null);
  const noopShare = judged.length ? judged.filter((s) => s.noop).length / judged.length : 0;
  // The board where it lives (config/tasks.json): TASKS.md, or the store's rows. Not readable: the file's rows, with a line.
  let board = read(root, 'TASKS.md');
  try {
    board = boardText(root, { fileText: board });
  } catch (e) {
    console.error(`effectiveness: stale claims counted from TASKS.md only (${String(e.message).slice(0, 160)})`);
  }
  const claims = staleClaims(board, nowMs);
  const prompts = Object.fromEntries(Object.entries(PROMPT_FILES).map(([id, fs]) => [ROUTINE[id], kb(fs.map((f) => read(root, f)).join(''))]));
  const errors = tickErrors(nowMs, hours, src.tickDir);
  const totalTokens = sum(sessions, 'tokens');
  const supTokens = byKind.supervisor?.tokens ?? 0;
  let driftLines = [];
  try {
    driftLines = [...protectedDrift(root), ...wiring()].map((d) => `${d.kind} ${d.file}${d.detail ? ` (${d.detail})` : ''}`);
  } catch {
    /* origin/main unreadable: the watchdog reports it */
  }
  let patches = [];
  try {
    patches = proposals(root).map((x) => ({ id: x.id, ageH: x.ageH, url: x.url, legacy: x.legacy })); // proposal pull requests and old-flow patches waiting for the owner
  } catch {
    /* none */
  }
  const flags = [];
  if (driftLines.length) flags.push(`PROTECTED-DRIFT ${driftLines.length} issue(s): ${driftLines.slice(0, 3).join('; ')}. For the owner: nothing in the fences changes this cycle`);
  if (judged.length >= LIMITS.minSessions && noopShare > LIMITS.noopShare) flags.push(`NOOP ${Math.round(noopShare * 100)}% of ${judged.length} sessions in ${hours} h changed nothing (limit ${LIMITS.noopShare * 100}%): the gate or the work picker starts sessions for nothing; tighten the gate that let them start`);
  for (const [k, a] of Object.entries(byKind)) {
    if (a.failed >= LIMITS.failedSessions) flags.push(`FAILED ${k}: ${a.failed} session(s) ended killed or failed; read the tick log and fix the cause`);
    const lim = LIMITS.sessionMin[k];
    if (lim && a.longest > lim) flags.push(`SLOW ${k}: longest session ${Math.round(a.longest)} min (limit ${lim})`);
  }
  for (const [k, v] of Object.entries(prompts)) if (v > LIMITS.promptKb && (byKind[k]?.sessions ?? 0) >= 1) flags.push(`PROMPT ${k}: ${v} KB read before the first action (limit ${LIMITS.promptKb}); cut prose and history, keep every rule`);
  if (errors >= LIMITS.tickErrors) flags.push(`TICKERR ${errors} tick-log errors in ${hours} h (kills, watchdog failures, gates with no verdict): read tick/*.log, fix the cause`);
  if (claims.stale >= LIMITS.staleClaims) flags.push(`BACKLOG ${claims.stale} claimed tasks older than ${LIMITS.staleClaimDays} days with no hand-back (${claims.ids.slice(0, 5).join(', ')}): the protocol says take over or hand back`);
  if (extras.ungated >= 1) flags.push(`UNGATED ${extras.ungated} lesson(s) seen twice with gate: none; build the machine check`);
  if (extras.escalated >= 1) flags.push(`ESCALATED ${extras.escalated} redo item(s) hit the loop limit: fix the cause (a Tier B cause becomes a patch for the owner)`);
  for (const x of patches.filter((q) => q.ageH >= LIMITS.patchH)) flags.push(`PATCH ${x.id} waits for the owner ${x.ageH} h; one line in the digest, not a new proposal`);
  if (totalTokens && supTokens / totalTokens > LIMITS.evolveCostShare && hours >= 24) flags.push(`EVOLVE-COST the supervisor used ${Math.round((100 * supTokens) / totalTokens)}% of all tokens in ${hours} h (limit ${LIMITS.evolveCostShare * 100}%): cut its work, not the shifts'`);
  const ex = expectations(nowMs, root, expectData);
  if (ex.ids.length && ex.working24 >= LIMITS.expectMinRuns && ex.cited24.size === 0) flags.push(`EXPECT-ADOPT none of ${ex.working24} working runs in 24 h has an "Advanced:" line: the report gate or the prompt injection (tick buildPrompt) is not reaching the agents`);
  else if (ex.ids.length && ex.working24 >= LIMITS.expectMinRuns) {
    for (const e of ex.ids.filter((x) => x.cadence === 'daily' && !ex.cited24.has(x.id))) flags.push(`EXPECT ${e.id} no run in 24 h claimed to advance it: give it an owner role in the shift rotation or fix the gap (EXPECTATIONS.md scorecard)`);
    for (const e of ex.ids.filter((x) => x.cadence === 'weekly' && !ex.cited7d.has(x.id))) flags.push(`EXPECT ${e.id} no run in 7 days claimed to advance it (weekly expectation)`);
  }
  if (!ex.ids.length) { /* no EXPECTATIONS.md in this tree: no expectation flags */ } else if (ex.probeAgeMin === null) flags.push('HEALTH-PROBE no probe record exists: the tick must run scripts/quality/probe.mjs (E2); check tick/*.log');
  else if (ex.probeAgeMin > LIMITS.probeStaleMin) flags.push(`HEALTH-PROBE last probe ${ex.probeAgeMin} min ago (limit ${LIMITS.probeStaleMin}): the probe is not running (the Mac asleep, or the tick broken)`);
  if (ex.ids.length && ex.probeFailing.length) flags.push(`PROBE-FAIL two probes in a row failed: ${ex.probeFailing.slice(0, 3).join('; ')}: a prod anomaly is a task with severity, or a written reason it is not one`);
  if (!ex.ids.length) { /* see above */ } else if (ex.eodYesterdayMissed) flags.push('EOD no end-of-day digest was sent for yesterday (E4): the supervise call or `eod.mjs send` failed; read tick/archestack-supervisor.log');
  else if (ex.eodTodayLate) flags.push(`EOD no digest for today yet at ${LIMITS.eodLateHour}:00 (E4)`);
  const kinds = [...new Set(flags.map((f) => f.split(' ')[0]))];
  return {
    hours, at: new Date(nowMs).toISOString(), sessions: sessions.length, ended: done.length, judged: judged.length, minutes: Math.round(sum(sessions, 'minutes')), tokens: totalTokens,
    tokens_per_session: withTok.length ? Math.round(sum(withTok, 'tokens') / withTok.length) : null,
    minutes_per_session: sessions.length ? Math.round((10 * sum(sessions, 'minutes')) / sessions.length) / 10 : null,
    noop_share: Number(noopShare.toFixed(3)), backlog: claims.stale, probe_age_min: ex.probeAgeMin, expect_open: ex.ids.filter((x) => x.cadence === 'daily' && !ex.cited24.has(x.id)).length, prompt_kb: Object.values(prompts).reduce((a, b) => a + b, 0), tick_errors: errors,
    expect: ex, byKind, prompts, patches, driftLines, flags, flagKinds: kinds,
  };
}

const lines = (m) => [
  `# Effectiveness, last ${m.hours} h (${m.at.slice(0, 16)}Z)`, '',
  '| Routine | Sessions | Minutes | Tokens (weighted, k) | Failed | Prompt KB |', '|---|---|---|---|---|---|',
  ...Object.entries(m.byKind).map(([k, a]) => `| ${k} | ${a.sessions} | ${Math.round(a.minutes)} | ${Math.round(a.tokens / 1000)} | ${a.failed} | ${m.prompts[k] ?? '-'} |`), '',
  `Total: ${m.sessions} sessions, ${m.minutes} min, ${Math.round(m.tokens / 1000)}k weighted tokens (${m.tokens_per_session === null ? 'n/a' : `${Math.round(m.tokens_per_session / 1000)}k`} per session) · no-op share ${Math.round(m.noop_share * 100)}% · stale claims ${m.backlog} · tick errors ${m.tick_errors}`,
  `Scorecard: probe ${m.expect.probeAgeMin === null ? 'none' : `${m.expect.probeAgeMin} min old`}${m.expect.probeFailing.length ? ' FAILING' : ''} · digest ${m.expect.eodEver ? (m.expect.eodYesterdayMissed ? 'yesterday MISSED' : 'ok') : 'never sent'} · cited in 24 h: ${[...m.expect.cited24].sort().join(', ') || 'none'} of ${m.expect.ids.filter((x) => x.cadence !== 'none').map((x) => x.id).join(', ') || 'n/a'}`,
  `Patches waiting for the owner: ${m.patches.map((x) => x.id).join(', ') || 'none'}`, '',
  ...(m.flags.length ? ['## FLAGS', ...m.flags.map((f) => `- ${f}`)] : ['No flags.']),
];

/** Lines the owner must see: only what he must decide or do. Empty when nothing. */
export function digestLines(m, { escalated = [] } = {}) {
  const out = [];
  const wiringLines = m.driftLines.filter((l) => /^guard-/.test(l));
  const fileLines = m.driftLines.filter((l) => !/^guard-/.test(l));
  if (fileLines.length) out.push(`${fileLines.length} protected item(s) differ from origin/main (first: ${fileLines[0].slice(0, 70)}): revert them, or open a proposal pull request (\`protected.mjs propose\`) and merge it.`);
  if (wiringLines.length) out.push('~/.claude/settings.json: the archestack-routine-guard matcher must be "Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|Task|mcp__.*" (you edit it; without Agent|Task a session past its token budget still spawns subagents).');
  for (const x of m.patches.slice(0, 3)) out.push(x.legacy ? `Old-flow patch ${x.id} waits ${x.ageH} h: \`node scripts/quality/protected.mjs migrate ${x.id}\` turns it into a pull request.` : `Proposal ${x.id} waits ${x.ageH} h: merge ${x.url ?? 'its pull request'} on GitHub.`);
  if (escalated.length) out.push(`Escalated (loop limit): ${escalated.slice(0, 3).join(', ')}.`);
  return out.slice(0, 6);
}

const o = args(process.argv.slice(2));
const [cmd] = o._;
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  if (cmd === 'report') {
    const hours = Number(o.hours ?? EVOLVE_EVERY_H);
    // lesson debt and escalations come from quality.mjs's own CLI: it imports this file, so a static import back would deadlock
    const Q = join(dirname(fileURLToPath(import.meta.url)), 'quality.mjs');
    const run = (...a) => spawnSync('node', [Q, ...a], { encoding: 'utf8', timeout: 60000 }).stdout ?? '';
    const extras = { ungated: run('lesson', 'list', '--debt').split('\n').filter((l) => /^L-?\S+ · /.test(l)).length, escalated: run('redo', 'list', '--all', '--max', '500').split('\n').filter((l) => / · escalated · /.test(l)).length };
    const m = measure(Date.now(), hours, { extras });
    const text = lines(m).join('\n');
    if (o.record) {
      writeState('metrics/effectiveness-latest.md', `${text}\n`);
      appendJsonl('effectiveness.jsonl', { hours, sessions: m.sessions, judged: m.judged, minutes: m.minutes, tokens: m.tokens, tokens_per_session: m.tokens_per_session, minutes_per_session: m.minutes_per_session, noop_share: m.noop_share, backlog: m.backlog, probe_age_min: m.probe_age_min, expect_open: m.expect_open, prompt_kb: m.prompt_kb, tick_errors: m.tick_errors, flags: m.flagKinds });
    }
    console.log(text);
  } else if (cmd === 'audit') {
    const days = Number(o.days ?? 7);
    const since = new Date(Date.now() - days * 864e5).toISOString();
    const reviews = readJsonl('reviews.jsonl').filter((r) => r.at >= since);
    const expected = Math.floor(days * 2 * 0.7);
    const out = [`Evolve audit, last ${days} d: ${reviews.length} review cycle(s) (expected at least ${expected} of ${days * 2}); eff snapshots ${readJsonl('effectiveness.jsonl').filter((r) => r.at >= since).length}`];
    if (reviews.length < expected) out.push(`AUDIT missing cycles: ${reviews.length} of ${days * 2}; find out why the supervise call did not run review.mjs (tick/archestack-supervisor.log)`);
    const snaps = readJsonl('effectiveness.jsonl').filter((r) => r.at >= since);
    if (snaps.length >= 2) {
      const a = snaps[0];
      const b = snaps.at(-1);
      out.push(`AUDIT trend first -> last: tokens/session ${a.tokens_per_session} -> ${b.tokens_per_session}, no-op ${Math.round(a.noop_share * 100)}% -> ${Math.round(b.noop_share * 100)}%, stale claims ${a.backlog} -> ${b.backlog}, prompt KB ${a.prompt_kb} -> ${b.prompt_kb}`);
    }
    const m = measure(Date.now(), days * 24);
    if (m.tokens && (m.byKind.supervisor?.tokens ?? 0) / m.tokens > LIMITS.evolveCostShare) out.push(`AUDIT cost: the supervisor used ${Math.round((100 * m.byKind.supervisor.tokens) / m.tokens)}% of all tokens (limit ${LIMITS.evolveCostShare * 100}%): cut its work`);
    console.log(out.join('\n'));
  } else if (cmd === 'digest') {
    const m = measure(Date.now(), EVOLVE_EVERY_H);
    const d = digestLines(m, {});
    if (d.length) console.log(d.join('\n'));
  } else {
    console.error('usage: effectiveness.mjs report [--hours 12] [--record] | audit [--days 7] | digest');
    process.exit(2);
  }
}
