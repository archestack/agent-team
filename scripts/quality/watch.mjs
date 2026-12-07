#!/usr/bin/env node
// Watch right after a deploy, and the smoke suite that grows with every user-visible change (agent-team/quality.md).
//   watch.mjs add --target site|studio-rc --sha SHA [--run-id ID] [--what TEXT]
//        agent-team-gate.sh calls it after `G deploy` (site) and on `G report` with a merged Studio PR (RC).
//   watch.mjs due      runs every check that is due (+1 h and +24 h after the deploy), one line per watch.
//                      Called by `G start`, so watches run every 30 min without a model.
//   watch.mjs smoke [--target T]   runs the smoke suite now (read-only, credential-free)
// A failing check is run once more before it counts. A finding becomes a redo item for the shift team
// (severe: home page down or 5xx = rollback candidate, put first everywhere).
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { appendJsonl, args, get, gh, readJsonl, ROOT, stopped, workerErrors } from './lib.mjs';
import { spawnSync } from 'node:child_process';
import { currentLevel } from './qa-level.mjs';

export const BASE = {
  site: process.env.SITE_URL ?? 'https://archestack.com',
  'studio-rc': process.env.STUDIO_RC_URL ?? 'https://studio-rc.archestack.com',
  studio: process.env.STUDIO_URL ?? 'https://studio.archestack.com',
};
// Workers whose analytics a watch reads (the site is static assets: no invocations to count).
const WORKER = { 'studio-rc': 'archestack-studio-rc', studio: 'archestack-studio' };
const BAD_TEXT = ['undefined', 'NaN', '[object Object]'];

export function scenarios(file = process.env.SMOKE_FILE ?? join(ROOT, 'agent-team/smoke.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).scenarios;
}

// One scenario: GET the page, expect the status, every `contains` string, none of `not` (plus the BAD_TEXT
// that only a render bug produces, checked in visible text only).
export async function runScenario(s) {
  const res = await get(BASE[s.target] + s.path);
  const problems = [];
  if (res.status !== (s.status ?? 200))
    problems.push(`status ${res.status}${res.error ? ` (${res.error})` : ''}`);
  for (const c of s.contains ?? []) if (!res.body.includes(c)) problems.push(`missing "${c}"`);
  const text = res.body.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, ' ');
  for (const c of [...(s.not ?? []), ...(s.html === false ? [] : BAD_TEXT)])
    if (new RegExp(`(^|\\s)${c.replace(/[[\]]/g, '\\$&')}(\\s|$)`).test(text))
      problems.push(`shows "${c}"`);
  if (s.visible && !problems.length)
    problems.push(...(await visibleCheck(BASE[s.target] + s.path, s.visible)));
  return problems;
}

// `visible: { selector, count }`: what a visitor sees after the page's scripts ran, which a GET cannot tell
// (2026-11-22: /browse/?q=unity-mcp said "2 of 4091" and showed all 4,091 rows; the HTML was fine). Headless
// Chromium through playwright-core. The shared browser cache gets cleared by disk cleanups (2026-11-22), so a
// missing browser is installed once (about 90 MB) instead of failing every watch.
// playwright-core from this checkout, else PW_CORE_DIR (a fresh shift worktree has no node_modules when the start gate
// runs: the gate passes the main checkout's copy), else the caller's cwd (protected.mjs propose runs the selftest on a
// scratch export with no node_modules, from the checkout that has them).
const pwDir = () =>
  [
    join(ROOT, 'node_modules/playwright-core'),
    process.env.PW_CORE_DIR,
    join(process.cwd(), 'node_modules/playwright-core'),
  ].find((d) => d && existsSync(join(d, 'index.mjs'))) ??
  join(ROOT, 'node_modules/playwright-core');
export async function playwright() {
  return import(pathToFileURL(join(pwDir(), 'index.mjs')).href);
}

export async function launch(chromium, timeoutMs) {
  try {
    return await chromium.launch({ timeout: timeoutMs });
  } catch (err) {
    if (!/Executable doesn't exist/.test(String(err?.message))) throw err;
    const r = spawnSync(
      process.execPath,
      [join(pwDir(), 'cli.js'), 'install', 'chromium-headless-shell'],
      { encoding: 'utf8', timeout: 300_000 },
    );
    if (r.status !== 0)
      throw new Error(
        `browser install failed: ${(r.stderr || r.stdout).trim().split('\n').at(-1)}`,
        { cause: err },
      );
    return chromium.launch({ timeout: timeoutMs });
  }
}

// Optional on `visible`: `phone: true` opens the page at 375 px (the phone-only caps of T-391 do not exist at 1280),
// `click: <selector>` clicks the first match before counting (a "Show all" button must reveal its rows), `min: N`
// replaces `count` with "at least N" (a row total that moves with the data), `max: N` adds "at most N" (R-20261204-6:
// a search for one project showed 2 rows the day it was written and 3 the day the data grew, and the exact count
// failed a deploy; `min: 1, max: 10` still fails when the filter shows every row). Never hardcode a count that the
// data moves: use min, or min and max.
export const viewportFor = (v) =>
  v?.phone ? { width: 375, height: 800 } : { width: 1280, height: 900 };
// R-20261130-21: a page script that fetches more rows (a long ranking's later pages, /browse/'s rest) finishes
// 0.5-1 s after load on a quiet machine and later on a busy one, so one count after a fixed sleep read 200 of 935
// rows and filed a SEVERE redo for a page that was fine. The count is retried until it matches or `waitMs` ends;
// a page that really is short still fails, after the wait.
export async function visibleProblem(
  page,
  { selector, count, min, max, click },
  waitMs = 8_000,
  stepMs = 250,
) {
  if (click) await page.locator(click).first().click({ timeout: 10_000 });
  const suffix = click ? ` after clicking "${click}"` : '';
  const deadline = Date.now() + waitMs;
  for (;;) {
    const n = await page.locator(selector).filter({ visible: true }).count();
    const ranged = min !== undefined || max !== undefined;
    if (ranged ? n >= (min ?? 0) && n <= (max ?? Infinity) : n === count) return null;
    if (Date.now() >= deadline) {
      const want = !ranged
        ? `${count}`
        : max === undefined
          ? `at least ${min}`
          : min === undefined
            ? `at most ${max}`
            : `${min} to ${max}`;
      return `${n} visible "${selector}", expected ${want}${suffix}`;
    }
    await page.waitForTimeout(stepMs);
  }
}

export async function visibleCheck(url, visible, timeoutMs = 45_000) {
  let browser;
  try {
    const { chromium } = await playwright();
    browser = await launch(chromium, timeoutMs);
    const page = await browser.newPage({ viewport: viewportFor(visible) });
    await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
    await page.waitForTimeout(1500); // the page's own scripts apply the query on load
    const p = await visibleProblem(page, visible);
    return p ? [p] : [];
  } catch (err) {
    return [`browser check could not run: ${String(err?.message ?? err).split('\n')[0]}`];
  } finally {
    await browser?.close().catch(() => {});
  }
}

// R-20261120-4: a watch judges its own deploy, so it runs only the scenarios that existed at its sha. A scenario a
// later PR added (its deploy still queued) failed the older deploy's +24 h check. Unknown sha or no git → all.
export function idsAt(sha) {
  const r = spawnSync('git', ['-C', ROOT, 'show', `${sha}:agent-team/smoke.json`], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (r.status !== 0) return null;
  try {
    return new Set(JSON.parse(r.stdout).scenarios.map((x) => x.id));
  } catch {
    return null;
  }
}

async function smoke(target, only = null) {
  const out = [];
  for (const s of scenarios().filter(
    (x) => (!target || x.target === target) && (!only || only.has(x.id)),
  )) {
    let problems = await runScenario(s);
    if (problems.length) problems = await runScenario(s); // re-run once: a pass now was a flake
    out.push({ id: s.id, target: s.target, problems, severe: !!s.severe });
  }
  return out;
}

// Is the deploy that carries SHA live? Site: a successful refresh.yml run that started after the merge.
// Studio RC: studioLive below.
function live(w) {
  if (w.target === 'site') {
    const out = gh([
      'run',
      'list',
      '-R',
      'your-org/ops',
      '--workflow',
      'refresh.yml',
      '--limit',
      '10',
      '--json',
      'createdAt,conclusion',
    ]);
    if (out === null) return null;
    return JSON.parse(out).some((r) => r.createdAt >= w.at && r.conclusion === 'success');
  }
  return studioLive(w.sha);
}

// Studio RC: is SHA live? Its own Workers Builds checks, or, when those failed, a newer main commit that
// contains SHA and built green (R-20261115-1: 56ee461 failed at 15:25, c95b5f0 deployed green 35 min later;
// reading only the merge commit opened a false SEVERE). true / false / null (unreadable or still building).
export function studioLive(sha, call = gh) {
  const own = workersOk(sha, call);
  if (own !== false) return own;
  const head = call(['api', 'repos/archestack/studio/commits/main', '--jq', '.sha'])?.trim();
  if (!head) return null;
  if (head === sha) return false;
  const cmp = call([
    'api',
    `repos/archestack/studio/compare/${sha}...${head}`,
    '--jq',
    '.status',
  ])?.trim();
  if (!cmp) return null;
  return ['ahead', 'identical'].includes(cmp) ? workersOk(head, call) : false;
}

function workersOk(sha, call) {
  const out = call([
    'api',
    `repos/archestack/studio/commits/${sha}/check-runs`,
    '--jq',
    '[.check_runs[] | select(.name | test("Workers|Cloudflare"; "i")) | .conclusion]',
  ]);
  if (out === null) return null;
  const cs = JSON.parse(out || '[]');
  if (!cs.length || cs.some((c) => c === null)) return null;
  return cs.every((c) => c === 'success');
}

const o = args(process.argv.slice(3));
const cmd = process.argv[2];

if (cmd === 'add') {
  if (!['site', 'studio-rc'].includes(o.target) || !o.sha) {
    console.error('watch add --target site|studio-rc --sha SHA');
    process.exit(2);
  }
  appendJsonl('watches.jsonl', {
    op: 'add',
    id: `${o.target}:${String(o.sha).slice(0, 12)}`,
    target: o.target,
    sha: o.sha,
    run_id: o.runId ?? null,
    what: o.what ?? '',
  });
  console.log(
    `watch added: ${o.target} ${String(o.sha).slice(0, 12)} (${currentLevel().level === 'high' ? '+15 min, +1 h, +6 h' : '+1 h'} and +24 h)`,
  );
} else if (cmd === 'due') {
  if (stopped()) process.exit(0);
  const all = readJsonl('watches.jsonl');
  const doneChecks = new Set(all.filter((e) => e.op === 'check').map((e) => `${e.id}#${e.n}`));
  const now = Date.now();
  // QA level (qa-level.mjs): at high, also +15 min (right after the deploy lands) and +6 h. Check ids stay 1 = +1 h and
  // 2 = +24 h, so a watch added at either level keeps its record.
  const { level } = currentLevel(now);
  const schedule =
    level === 'high'
      ? [
          [3, 0.25],
          [1, 1],
          [4, 6],
          [2, 24],
        ]
      : [
          [1, 1],
          [2, 24],
        ];
  let shown = 0;
  for (const w of all.filter((e) => e.op === 'add')) {
    // The latest due check covers the earlier ones (a watch first seen at +3 h runs +1 h, not +15 min); +24 h ends it.
    const doneUpTo = Math.max(
      0,
      ...schedule.filter(([n]) => doneChecks.has(`${w.id}#${n}`)).map(([, h]) => h),
    );
    const due = doneChecks.has(`${w.id}#2`)
      ? []
      : schedule.filter(([, h]) => h > doneUpTo && now - new Date(w.at) >= h * 36e5);
    for (const [n, hours] of due.slice(-1)) {
      const isLive = live(w);
      const results = await smoke(w.target, idsAt(w.sha));
      const failed = results.filter((r) => r.problems.length);
      // Not live yet before +24 h: a failing smoke tested the old site against this sha's scenarios (a false finding
      // that would also hold the QA level at high). Record nothing; the next call checks again.
      if (isLive === false && hours < 24 && failed.length) {
        console.log(
          `watch ${w.id} +${hours} h: waiting (deploy not live yet; smoke ${results.length - failed.length}/${results.length} on the old site)`,
        );
        shown++;
        break;
      }
      // New errors in Workers analytics since the deploy: over 1% of requests and at least 5.
      const errs = WORKER[w.target] ? await workerErrors(WORKER[w.target], 1) : null;
      if (errs && errs.errors >= 5 && errs.errors > errs.requests / 100)
        failed.push({
          id: 'worker-errors',
          problems: [`${errs.errors} errors in ${errs.requests} requests last hour`],
          severe: true,
        });
      // isLive === false at check 1 is a timing note only: the site deploys on a schedule (01:30/13:30 UTC),
      // so a fresh merge may not deploy within 1 h. Only flag "deploy not live" as a finding at check 2 (+24 h),
      // where a missing deploy is a real problem. Smoke failures are findings at any check.
      const finding = (isLive === false && hours >= 24) || failed.length > 0;
      const severe = failed.some((f) => f.severe) || (isLive === false && hours >= 24);
      appendJsonl('watches.jsonl', {
        op: 'check',
        id: w.id,
        n,
        live: isLive,
        failed: failed.map((f) => `${f.id}: ${f.problems.join(', ')}`),
        run_id: w.run_id,
      });
      if (finding) {
        const why = [
          isLive === false ? 'deploy not live' : '',
          ...failed.map((f) => `${f.id}: ${f.problems.join(', ')}`),
        ]
          .filter(Boolean)
          .join('; ');
        spawnSync(
          'node',
          [
            join(ROOT, 'scripts/quality/quality.mjs'),
            'redo',
            'add',
            '--to',
            'shift',
            '--kind',
            'watch',
            '--sig',
            `watch:${w.target}:${failed.map((f) => f.id).join('+') || 'live'}`,
            '--found',
            `${w.target} ${w.sha.slice(0, 12)} check ${n}: ${why}`.slice(0, 300),
            '--evidence',
            `run ${w.run_id ?? '-'}; ${w.what}`.slice(0, 200),
            '--fix',
            severe
              ? 'rollback candidate: revert the merge or fix forward now, then add a smoke scenario for it'
              : 'fix the cause, keep the scenario green',
            ...(severe ? ['--severe'] : []),
            '--run-id',
            w.run_id ?? '',
          ],
          { stdio: 'ignore' },
        );
      }
      console.log(
        `watch ${w.id} +${hours} h: ${finding ? `FINDING${severe ? ' SEVERE' : ''} (redo item opened)` : 'ok'} · live ${isLive ?? 'unreadable'} · smoke ${results.length - failed.length}/${results.length}`,
      );
      shown++;
      break; // one check per watch per call
    }
  }
  if (!shown) console.log('watch: nothing due');
} else if (cmd === 'smoke') {
  const results = await smoke(o.target);
  for (const r of results)
    console.log(
      `${r.problems.length ? 'FAIL' : 'ok  '} ${r.target} ${r.id}${r.problems.length ? ` -> ${r.problems.join(', ')}` : ''}`,
    );
  process.exit(results.some((r) => r.problems.length) ? 1 : 0);
} else if (process.argv[1]?.endsWith('watch.mjs')) {
  // imported (selftest): no CLI
  console.error('watch.mjs add|due|smoke');
  process.exit(2);
}
