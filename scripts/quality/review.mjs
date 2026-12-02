#!/usr/bin/env node
// System review every 12 h (the owner 2026-11-19): the team grades its own day, not only each run. No model.
// Autograde checks one run at a time, so it cannot see what only shows across runs: on 2026-11-19 half the
// deploys ended cancelled, a third of the runs were redo work and 8 reports carried the same "usage tool
// unavailable" note, and nothing picked any of it up. This script reads the last 12 h of runs, redo events and
// refresh.yml runs; each finding becomes a redo item of kind `system`, which the next shift takes first
// (shift.md 2.0), fixes at the root with a machine check and registers as a bet (quality.md "Self-changes are
// bets"). A finding that comes back after its item was closed escalates to the owner (the redo loop limit).
//   node scripts/quality/review.mjs [--apply] [--if-due] [--hours 12] [--refresh <runs.json>]
//   --apply   open the redo items and record the review in reviews.jsonl (without it: print only)
//   --if-due  do nothing when the last recorded review is younger than the window
// The same cycle is the evolve job (the owner 2026-11-20): it also measures effectiveness (effectiveness.mjs: objective numbers the graded agents
// do not write), turns each FLAG into one redo item of kind `system` (at most MAX_EVOLVE_ITEMS a cycle, so the job and the work it makes
// stay small), keeps or sends back last week's self-changes on those numbers (`proposal check` decisions), and writes the lines the owner must
// see to digest.md (empty when there is nothing to decide; status.mjs prints it). No model. A Tier B cause (a file in config/protected.json)
// is fixed by a proposal pull request for the owner to merge, not by an edit: the redo item says so.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, gh, median, readJsonl, writeState } from './lib.mjs';
import { digestLines, measure } from './effectiveness.mjs';
import { lessons, proposalDecisions, redoItems } from './quality.mjs';

const o = args(process.argv.slice(2));
const HOURS = Number(o.hours ?? 12);
const now = Date.now();
const since = new Date(now - HOURS * 36e5).toISOString();

const lastReview = readJsonl('reviews.jsonl').at(-1)?.at;
if (o.ifDue && lastReview && now - Date.parse(lastReview) < (HOURS - 0.5) * 36e5) {
  console.log(`system review: not due (last ${lastReview.slice(0, 16)}Z, every ${HOURS} h)`);
  process.exit(0);
}

// Thresholds: a finding must be a pattern, not one bad run.
const MIN_RUNS = 4; // fewer runs in the window → no shares are judged
const REDO_SHARE = 0.25;
const DEPLOY_BAD = 3;
const REPEAT = 3;
const FALSE_REDO = 2;

const runs = readJsonl('runs.jsonl').filter((r) => r.at > since && r.routine === 'shift');
const redo = readJsonl('redo.jsonl').filter((e) => e.at > since);
const findings = [];
const add = (sig, found, evidence, fix) => findings.push({ sig: `system:${sig}`, found, evidence, fix });
const ROOT_FIX =
  'root cause first (job timings, logs, the code path), then the fix in code or a machine check with a selftest or CI case, one PR; then Q proposal add <commit> misses down "<hypothesis>". No new prose rule';

// 1. Share of runs spent on redo work.
const isRedo = (r) => /\bredo\b|R-\d{8}-\d+/i.test(r.item ?? '');
const redoRuns = runs.filter(isRedo);
if (runs.length >= MIN_RUNS && redoRuns.length / runs.length >= REDO_SHARE) {
  const kinds = {};
  for (const e of redo.filter((x) => x.op === 'open')) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  const top = Object.entries(kinds).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k} ${n}`).join(', ');
  add('redo-share', `${redoRuns.length} of ${runs.length} shift runs in ${HOURS} h were redo work${top ? ` (opened: ${top})` : ''}`,
    redoRuns.slice(0, 5).map((r) => r.run_id).join(' '),
    `stop the most frequent kind at its source: a check that refuses it before the run is logged or the PR merges. ${ROOT_FIX}`);
}

// 2. Redo items closed with nothing to fix: the check that opened them sends correct work back.
const falseRedo = redo.filter((e) => e.op === 'done' && /no (code|site) change|never existed|false positive|nothing to fix/i.test(e.evidence ?? ''));
if (falseRedo.length >= FALSE_REDO) {
  add('false-redo', `${falseRedo.length} redo items were closed with nothing to fix`, falseRedo.map((e) => e.id).join(' '),
    `find the check that opened them and make it right: a failing selftest case first. ${ROOT_FIX}`);
}

// 3. Deploys that did not end green.
const refreshJson = typeof o.refresh === 'string'
  ? readFileSync(o.refresh, 'utf8')
  : gh(['run', 'list', '-R', 'your-org/ops', '--workflow', 'refresh.yml', '--limit', '60', '--json', 'conclusion,createdAt,databaseId']);
const refresh = refreshJson ? JSON.parse(refreshJson).filter((r) => r.createdAt > since && r.conclusion) : [];
const bad = refresh.filter((r) => !['success', 'skipped'].includes(r.conclusion));
if (bad.length >= DEPLOY_BAD) {
  const by = {};
  for (const r of bad) by[r.conclusion] = (by[r.conclusion] ?? 0) + 1;
  add('deploy', `${bad.length} of ${refresh.length} refresh.yml runs in ${HOURS} h did not end success (${Object.entries(by).map(([k, n]) => `${k} ${n}`).join(', ')})`,
    bad.slice(0, 3).map((r) => `https://github.com/your-org/ops/actions/runs/${r.databaseId}`).join(' '),
    `read the job and step timings of one bad run against one good run, and the log of the step that stopped; a cancelled or failed run may mean the merge is not live. ${ROOT_FIX}`);
}

// 4. The same trouble noted in several reports and worked around each time.
const TROUBLE = /unavailable|unreadable|cancell?ed|timed out|timeout|not deployed|offline|refused|could not|cannot|failed|blocked/i;
const key = (s) => s.toLowerCase().replace(/https?:\S+/g, '').replace(/[#@]?\b[\w-]*\d[\w.:-]*\b/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
const seen = new Map();
for (const r of runs) {
  const clauses = new Set((r.did ?? '').split(/[;·,→]|\s-\s/).filter((c) => TROUBLE.test(c)).map(key).filter((k) => k.length >= 12));
  for (const k of clauses) seen.set(k, [...(seen.get(k) ?? []), r.run_id]);
}
for (const [k, ids] of [...seen].filter(([, ids]) => ids.length >= REPEAT).sort((a, b) => b[1].length - a[1].length).slice(0, 3)) {
  add(`repeat:${k.replace(/ /g, '-')}`, `${ids.length} reports in ${HOURS} h carry the same trouble and went on: "${k}"`, ids.slice(0, 5).join(' '),
    `a trouble noted ${REPEAT}+ times is nobody's until it is an item: find what breaks and fix that, not the note. ${ROOT_FIX}`);
}

// 5. Effectiveness: measured against effort, from sources the agents do not write. Flags the shift can fix become items; the owner's go to the digest.
const MAX_EVOLVE_ITEMS = 3;
const EVOLVE_ORDER = ['PROBE-FAIL', 'HEALTH-PROBE', 'EXPECT-ADOPT', 'EOD', 'EXPECT', 'FAILED', 'NOOP', 'TICKERR', 'SLOW', 'BACKLOG', 'PROMPT', 'UNGATED', 'EVOLVE-COST'];
const BET = { 'HEALTH-PROBE': 'eff_probe_age_min down', 'EXPECT-ADOPT': 'eff_expect_open down', EXPECT: 'eff_expect_open down', NOOP: 'eff_noop_share down', FAILED: 'eff_tick_errors down', SLOW: 'eff_minutes_per_session down', PROMPT: 'eff_prompt_kb down', TICKERR: 'eff_tick_errors down', BACKLOG: 'eff_backlog down', 'EVOLVE-COST': 'eff_tokens_per_session down' };
const eff = measure(now, HOURS, { extras: { ungated: lessons().filter((l) => l.seen >= 2 && l.gate === 'none').length, escalated: redoItems().filter((i) => i.status === 'escalated').length } });
const previous = readJsonl('effectiveness.jsonl').slice(-2);
const survived = (k) => previous.length === 2 && previous.every((x) => (x.flags ?? []).includes(k));
const TIER = 'Tier A (not in config/protected.json): failing selftest case first, own commit. Tier B (the guard refuses the edit): write the edited copy to /tmp and run `node scripts/quality/protected.mjs propose <id> "<title>" "<why, metric, risk>" <rel>=<copy>`; it opens a pull request that the owner merges';
let opened = 0;
for (const f of eff.flags.filter((x) => EVOLVE_ORDER.includes(x.split(' ')[0])).sort((a, b) => EVOLVE_ORDER.indexOf(a.split(' ')[0]) - EVOLVE_ORDER.indexOf(b.split(' ')[0]))) {
  const kind = f.split(' ')[0];
  if (opened >= MAX_EVOLVE_ITEMS) break;
  opened++;
  const again = survived(kind) ? ' This flag survived three cycles: the earlier fixes did not move it, so look for a different cause or hand it back with the numbers; do not repeat the same fix and do not raise the threshold.' : '';
  add(`eff:${kind === 'EXPECT' ? `EXPECT:${f.split(' ')[1]}` : kind}`, `effectiveness: ${f}`, 'effectiveness.jsonl, tick/*.json', `find the cause from the tick log and the sessions' transcripts. ${TIER}. Then \`Q proposal add <commit> ${BET[kind] ?? 'eff_tokens_per_session down'} "<hypothesis>"\` so the next cycle keeps or reverts it on the number.${again}`);
}
// Last week's self-changes: the numbers decide, not a grade. KEEP closes the bet; REVERT becomes an item (a revert PR, then close).
const decisions = proposalDecisions();
const kept = decisions.filter((d) => d.verdict === 'KEEP');
const reverted = decisions.filter((d) => d.verdict === 'REVERT');
const Q0 = join(dirname(fileURLToPath(import.meta.url)), 'quality.mjs');
if (o.apply) {
  for (const d of kept) spawnSync('node', [Q0, 'proposal', 'close', d.commit, 'kept'], { encoding: 'utf8' });
  for (const d of reverted) add(`proposal:${d.commit}`, `self-change ${d.commit} made ${d.metric} worse: ${d.before} -> ${d.after}`, 'proposals.jsonl, effectiveness.mjs', `revert ${d.commit} in its own PR, then \`Q proposal close ${d.commit} reverted\` and add a lesson "<change> did not move ${d.metric}"`);
}
const digest = digestLines(eff, { escalated: redoItems().filter((i) => i.status === 'escalated').map((i) => i.id) });

const cost = median(runs.map((r) => Number(r.calls)).filter((n) => n > 0));
console.log(`effectiveness, last ${HOURS} h: ${eff.sessions} sessions, ${eff.tokens_per_session === null ? 'n/a' : `${Math.round(eff.tokens_per_session / 1000)}k`} weighted tokens each, ${Math.round(eff.noop_share * 100)}% no-op, ${eff.backlog} stale claims, ${eff.tick_errors} tick errors; flags: ${eff.flagKinds.join(' ') || 'none'}; bets kept ${kept.length}, sent back ${reverted.length}`);
console.log(`system review, last ${HOURS} h: ${runs.length} shift runs, ${redoRuns.length} redo; refresh ${refresh.length - bad.length} of ${refresh.length} success; median ${cost ?? 'n/a'} tool calls a run; ${findings.length} findings`);
const Q = join(dirname(fileURLToPath(import.meta.url)), 'quality.mjs');
for (const f of findings) {
  console.log(`- ${f.sig}: ${f.found}`);
  if (!o.apply) continue;
  const r = spawnSync('node', [Q, 'redo', 'add', '--to', 'shift', '--kind', 'system', '--sig', f.sig, '--found', f.found, '--evidence', f.evidence || 'runs.jsonl', '--fix', f.fix], { encoding: 'utf8' });
  console.log(`  ${(r.stdout || r.stderr).trim().split('\n').at(-1)}`);
}
if (o.apply) {
  spawnSync('node', [join(dirname(fileURLToPath(import.meta.url)), 'effectiveness.mjs'), 'report', '--hours', String(HOURS), '--record'], { encoding: 'utf8', timeout: 120000 });
  writeState('digest.md', digest.length ? `${digest.map((l) => `- ${l}`).join('\n')}\n` : '');
}
if (o.apply) appendJsonl('reviews.jsonl', { eff_flags: eff.flagKinds, eff_items: opened, bets_kept: kept.length, bets_reverted: reverted.length, digest_lines: digest.length, hours: HOURS, runs: runs.length, redo_runs: redoRuns.length, refresh: refresh.length, refresh_bad: bad.length, findings: findings.map((f) => f.sig) });
