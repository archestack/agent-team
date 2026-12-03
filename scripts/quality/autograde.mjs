#!/usr/bin/env node
// The supervisor's deterministic grading (agent-team/supervisor.md step 2). No model: the machine checks every
// run since the last supervisor run, so the model only judges a small sample and the cost stays flat.
//   autograde.mjs [--since ISO] [--apply] [--run-id SUPERVISOR_RUN]
// Per run: report format, PR merged with green checks, live URLs answer, a smoke scenario for site changes,
// cost limits. Also: hidden checks the builders never run, the precheck audit, tasks that bypassed task.mjs.
// --apply opens a redo item per miss (to: shift) and writes one grade line per graded run.
/* global fetch, AbortSignal, URL */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, get, gh, isOwnerSession, readJsonl, ROOT, visibleText } from './lib.mjs';
import { taskRows, taskErrors } from './task.mjs';
import { boardText } from '../board-text.mjs';

// tokens are priced units (fresh input 1, cache read 0.1, output 5). Raw cache reads only count context size times
// calls, so 15M raw capped a whole task at about 100 calls and contradicted the 150-call scope bar (R-20261113-7).
export const LIMITS = { calls: 150, tokens: 4_000_000 };
export const pricedTokens = (t) => (t ? (t.in ?? 0) + 0.1 * (t.cached ?? 0) + 5 * (t.out ?? 0) : 0);
// npmjs.com/package/* blocks non-browser clients (403); rewrite to registry.npmjs.org to check existence.
export function liveCheckUrl(url) {
  const m = url.match(/^https?:\/\/(?:www\.)?npmjs\.com\/package\/([^/]+(?:\/[^/]+)?)(?:$|\/)/);
  if (!m) return url;
  return `https://registry.npmjs.org/${m[1].replace('/', '%2F')}`;
}
// A run may ship its change and its smoke scenario in two PRs (R-20261119-7: #1039 + #1040): the run misses only
// when none of its merged hq PRs adds the scenario. prs: [{ repo, state, files }].
export function smokeMiss(prs) {
  const hq = prs.filter((p) => p.repo === 'hq' && p.state === 'MERGED');
  const site = hq.find((p) => p.files.some((x) => /^site\/src\/(pages|components|layouts)\//.test(x)));
  return site && !hq.some((p) => p.files.includes('agent-team/smoke.json')) ? site : null;
}
// One miss per PR (R-20261122-20: #1152 was charged to five runs that only cited it, 5 redo items for one missing scenario):
// a PR already charged in the redo log, in any status, is not charged again to a run that merely names it.
export const smokeCharged = (items, repo, n) => (items ?? []).some((i) => i.op === 'open' && i.kind === 'no-smoke' && String(i.found ?? '').includes(`${repo}#${n} changed what visitors see`));
// A report that says the page is live after the next refresh/deploy: a 404 now is expected, not a miss (R-20261119-8).
// Redo work is named 'Redo R-…' or just 'R-20261119-NN …'; either way it may close with no code change (R-20261119-19).
// A render bug prints a bare undefined/NaN/[object Object]; the English phrase "undefined behavior" in a project's issue title is not one (R-20261126-2).
// The word NaN in prose ("an empty-list NaN bug", archestack.com/best-of-ai/learning/) is not a value either (R-20261203-16): NaN followed by bug/error/issue/check/handling passes.
export const showsRenderBug = (text) => /(^|\s)(undefined(?!\s+behavio)|NaN(?!\s+(?:bugs?|errors?|issues?|checks?|handling)\b)|\[object Object\])(\s|$)/.test(text);
// A coordinator job names it 'redo R-…' or 'redo-severe R-…' in lower case (R-20261130-26, -27), so the match ignores case.
export const isRedoItem = (item) => /^(redo(-severe)? )?R-\d/i.test(item ?? '');
// A session that ended with no report is recorded by the coordinator as '<role> unreported'; the lead counts it on its own, so it is not also a names-no-PR miss (R-20261130-26, -27).
export const isUnreported = (who) => /\bunreported$/.test(who ?? '');
export const liveDeferred = (r) => /after (the|a) next (refresh|deploy|publish)/i.test(r.did ?? '');
// The page links of a report that do not answer: [{ url, status, error }]. Shared with the report gate
// (check-links.mjs), so a wrong link is refused before it is logged, not sent back as a redo an hour later.
export async function linkMisses(links, did, fetchUrl = get) {
  const pages = links.filter((l) => /^https?:\/\//.test(l) && !/github\.com/.test(l));
  const res = await Promise.all(pages.map(async (url) => ({ url, ...(await fetchUrl(liveCheckUrl(url))) })));
  return res.filter((x) => (x.status === 0 || x.status >= 400) && !(x.status === 404 && liveDeferred({ did })));
}
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
const o = isMain ? args(process.argv.slice(2)) : {};
const runs = isMain ? readJsonl('runs.jsonl') : [];
const since = typeof o.since === 'string' ? o.since : (runs.filter((r) => r.routine === 'supervisor').at(-1)?.at ?? '1970');
const toGrade = runs.filter((r) => r.routine !== 'supervisor' && r.at > since);
const PR = /github\.com\/archestack\/([\w.-]+)\/pull\/(\d+)/;

export function formatMiss(r) {
  const d = r.did ?? '';
  return /(found|researched):/i.test(d) && /(did|skipped):/i.test(d) ? null : 'report lacks "found:/researched:" and "did:/skipped:"';
}
export function costMiss(r) {
  // the 150-call / 15M bar is for agent shifts; a the owner session is his own long interactive one, a shift cannot redo it
  if (isOwnerSession(r.who)) return null; // plain "owner" and "claude" labels are his sessions too (R-20261129-2: 218 calls; -14: 189; -16: 229)
  const t = pricedTokens(r.tokens);
  if (r.calls > LIMITS.calls) return `${r.calls} tool calls (limit ${LIMITS.calls})`;
  if (t > LIMITS.tokens) return `${(t / 1e6).toFixed(1)}M priced tokens (limit ${LIMITS.tokens / 1e6}M)`;
  return null;
}

// A check re-run after a failure or cancel leaves the old red run in statusCheckRollup next to the later green one
// (#1154: protected-paths red 06:51, green 10:06, merged green, graded gate-bypass ×9). Only the latest run of each check counts.
// A check that started after the merge is a branch build of the deleted PR branch (studio#693: Workers Builds
// failed 7 s after the merge, the merge commit built green): it gated nothing, so it is not counted (R-20261125-8).
export function redChecks(rollup, mergedAt) {
  const latest = new Map();
  const merged = Date.parse(mergedAt || '') || 0;
  for (const x of rollup ?? []) {
    if (merged && Date.parse(x.startedAt || '') > merged) continue;
    const key = x.name ?? x.context ?? '';
    const t = Date.parse(x.completedAt || x.startedAt || '') || 0;
    const prev = latest.get(key);
    if (!prev || t >= prev.t) latest.set(key, { t, x });
  }
  return [...latest.values()].map((v) => v.x).filter((x) => !['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(x.conclusion ?? x.state ?? ''));
}

async function gradeRun(r) {
  const misses = [];
  const add = (kind, found) => misses.push({ kind, found });
  const f = formatMiss(r);
  if (f) add('report-format', f);
  const c = costMiss(r);
  if (c) add('cost', c);
  const prLink = r.links.find((l) => PR.test(l));
  if (r.result === 'done' && !prLink && !/^owner(-session)?\b|^duty/.test(r.who) && !isUnreported(r.who) && !isRedoItem(r.item)) add('evidence', 'a run that changed something names no PR');
  const seen = [];
  if (prLink) {
    const [, repo, n] = prLink.match(PR);
    const out = gh(['pr', 'view', n, '-R', `archestack/${repo}`, '--json', 'state,mergedAt,statusCheckRollup,files']);
    if (out) {
      const pr = JSON.parse(out);
      const red = redChecks(pr.statusCheckRollup, pr.mergedAt);
      if (pr.state === 'OPEN' && Date.now() - new Date(r.at) > 6 * 36e5) add('unmerged', `${repo}#${n} still open 6 h after the run`);
      if (pr.state === 'MERGED' && red.length) add('gate-bypass', `${repo}#${n} merged with ${red.map((x) => x.name ?? x.context).join(', ')} not green`);
      seen.push({ repo, n, state: pr.state, files: (pr.files ?? []).map((x) => x.path) });
    }
  }
  for (const l of r.links.filter((x) => PR.test(x) && x !== prLink)) {
    const [, repo, n] = l.match(PR);
    const out = gh(['pr', 'view', n, '-R', `archestack/${repo}`, '--json', 'state,files']);
    if (out) seen.push({ repo, n, state: JSON.parse(out).state, files: (JSON.parse(out).files ?? []).map((x) => x.path) });
  }
  const noSmoke = smokeMiss(seen);
  if (noSmoke && !smokeCharged(readJsonl('redo.jsonl'), noSmoke.repo, noSmoke.n)) add('no-smoke', `${noSmoke.repo}#${noSmoke.n} changed what visitors see and added no smoke scenario`);
  for (const m of await linkMisses(r.links, r.did)) add('live-check', `${m.url} answers ${m.status || m.error}`);
  return misses;
}

// Hidden checks: invariants of the live system the builders never run (they are not in shift.md, rules.md or
// any playbook). Five random sitemap pages plus Studio's security headers.
async function hidden() {
  const misses = [];
  const sm = await get('https://archestack.com/sitemap.xml');
  const urls = [...sm.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  for (let i = 0; i < Math.min(5, urls.length); i++) {
    const url = urls[Math.floor(Math.random() * urls.length)];
    const res = await get(url);
    const text = visibleText(res.body);
    const bad = [];
    if (res.status !== 200) bad.push(`status ${res.status}`);
    if (res.status === 200 && !/<title>[^<]{5,}/.test(res.body)) bad.push('no title');
    if (res.status === 200 && !/rel="canonical"/.test(res.body)) bad.push('no canonical');
    if (showsRenderBug(text)) bad.push('shows undefined/NaN');
    if (res.body.length > 1_500_000) bad.push(`${(res.body.length / 1e6).toFixed(1)} MB of HTML`);
    if (bad.length) misses.push({ kind: 'hidden-test', found: `${url}: ${bad.join(', ')}`, sig: `hidden:${new URL(url).pathname.split('/')[1]}:${bad[0]}` });
  }
  for (const base of ['https://studio-rc.archestack.com', 'https://studio.archestack.com']) {
    try {
      const res = await fetch(base + '/', { signal: AbortSignal.timeout(15_000) });
      const lack = ['content-security-policy', 'x-content-type-options', 'strict-transport-security'].filter((h) => !res.headers.get(h));
      if (lack.length) misses.push({ kind: 'hidden-test', found: `${base} lacks ${lack.join(', ')}`, sig: `hidden:studio-headers:${base}` });
    } catch {
      /* network: unreadable is not a finding */
    }
  }
  return misses;
}

// Precheck audit: a decision the scripts got wrong is a script finding.
function precheckAudit() {
  const misses = [];
  for (const d of readJsonl('prechecks.jsonl').filter((x) => x.at > since)) {
    if (d.routine === 'supervisor' && d.decision === 'IDLE' && runs.some((r) => r.routine !== 'supervisor' && r.at > d.last_run && r.at < d.at))
      misses.push({ kind: 'script', found: `supervisor precheck said IDLE at ${d.at} while runs waited`, sig: 'script:precheck:supervisor-idle' });
    if (d.routine === 'shift' && d.decision === 'FULL' && String(d.slot_ages ?? '').split(',').some((m) => Number(m) > 180))
      misses.push({ kind: 'script', found: `shift precheck said FULL at ${d.at} counting a dead slot (${d.slot_ages} min)`, sig: 'script:precheck:shift-full' });
  }
  return misses;
}

// Task rows added on main since the last grade without task.mjs (no line in tasks-added.jsonl), or below the standard.
function taskAudit() {
  const logged = new Set(readJsonl('tasks-added.jsonl').map((x) => x.id));
  const misses = [];
  let board = '';
  try {
    board = boardText(ROOT); // TASKS.md, or the store's rows when the board lives there (config/tasks.json)
  } catch (e) {
    console.error(`autograde: the task audit is skipped this run, the board could not be read (${String(e.message).slice(0, 160)})`);
  }
  for (const row of taskRows(board).filter((t) => t.n > 378)) {
    if (!logged.has(row.id)) misses.push({ kind: 'task-standard', found: `${row.id} was written without scripts/quality/task.mjs`, sig: `task:bypass:${row.id}` });
    const errs = taskErrors(row.text);
    if (errs.length) misses.push({ kind: 'task-standard', found: `${row.id}: ${errs.join('; ')}`, sig: `task:standard:${row.id}` });
  }
  return misses;
}

if (isMain) {
const lines = [];
const apply = (m, runId) => {
  if (!o.apply) return;
  spawnSync('node', [join(ROOT, 'scripts/quality/quality.mjs'), 'redo', 'add', '--to', m.to ?? 'shift', '--kind', m.kind, '--sig', m.sig,
    '--found', m.found.slice(0, 300), '--evidence', runId ?? 'autograde', '--fix', m.fix ?? 'fix it at the cause, then mark the redo item done with evidence',
    ...(runId ? ['--run-id', runId] : [])], { stdio: 'ignore' });
};
const categories = {};
let passRuns = 0;
for (const r of toGrade) {
  const ms = await gradeRun(r);
  for (const m of ms) categories[m.kind] = (categories[m.kind] ?? 0) + 1;
  if (!ms.length) passRuns++;
  lines.push(`${ms.length ? 'MISS' : 'ok  '} ${r.run_id} · ${r.who} · ${r.item}${ms.map((m) => `\n     ${m.kind}: ${m.found}`).join('')}`);
  for (const m of ms) apply({ ...m, sig: `${m.kind}:${r.item}`.slice(0, 120), found: `${r.who}: ${m.found}` }, r.run_id);
}
const extra = [...(o.hidden === 'false' ? [] : await hidden()), ...precheckAudit(), ...taskAudit()];
for (const m of extra) {
  categories[m.kind] = (categories[m.kind] ?? 0) + 1;
  lines.push(`MISS ${m.kind}: ${m.found}`);
  apply({ ...m, fix: m.kind === 'script' ? 'add a failing case to scripts/quality/selftest.mjs first, then fix the script' : undefined }, null);
}
if (o.apply && toGrade.length) {
  appendJsonl('grades.jsonl', {
    routine: 'shift', by: 'autograde', run_ids: toGrade.map((r) => r.run_id), pass: passRuns, miss: toGrade.length - passRuns + extra.length,
    redo_opened: Object.values(categories).reduce((s, n) => s + n, 0), redo_closed: 0, escalated: 0, categories,
  });
}
// The sample the model judges (supervisor.md step 3): the costliest working run and one other merged run.
const working = toGrade.filter((r) => r.result === 'done').sort((a, b) => (b.tokens?.cached ?? 0) - (a.tokens?.cached ?? 0));
const sample = [working[0], working.length > 1 ? working[1 + Math.floor(Math.random() * (working.length - 1))] : null].filter(Boolean);
console.log(`autograde since ${since}: ${toGrade.length} runs, ${passRuns} clean, misses by kind ${JSON.stringify(categories)}`);
console.log(lines.join('\n') || 'no runs');
console.log(`SAMPLE ${sample.map((r) => `${r.run_id} ${r.links[0] ?? '-'}`).join(' | ') || 'none'}`);
}
