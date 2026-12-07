#!/usr/bin/env node
/* global document, getComputedStyle */
// Pre-publish UI gate: the built site (site/dist) in headless Chromium BEFORE it ships, so a page that breaks
// only after its scripts run is stopped by refresh, not found by a visitor (2026-11-22: /browse/ search said
// "2 of 4091" and showed every row for 3 h over 4 deploys; every check then read HTML only).
//   node scripts/quality/check-ui.mjs [DIST]     (refresh runs it after check:dist; default site/dist)
// Opens every site page in agent-team/smoke.json (the suite grows with each visitor-facing change) and fails on:
//   - an element with the `hidden` attribute that still renders (a display rule beat [hidden])
//   - a table row or cell taken out of table layout, or (at 1280 px) a .table-wrap table wider than its box
//   - a JavaScript error on the page
//   - a scenario's `visible: { selector, count }` that does not match (optional `phone: true` = 375 px wide,
//     `click: <selector>` = click it first, `min: N` = at least N instead of exactly `count`, `max: N` = at most N)
// Exit 1 with one line per problem. The browser is installed once if missing (watch.mjs launch).
//   node scripts/quality/check-ui.mjs --live [--if-due]   the same on the live site (shift start runs it; see liveSweep)
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { appendJsonl, gh, readJsonl, ROOT } from './lib.mjs';
import { BASE, launch, playwright, scenarios, viewportFor, visibleProblem } from './watch.mjs';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.xml': 'application/xml', '.txt': 'text/plain', '.woff2': 'font/woff2', '.png': 'image/png', '.webp': 'image/webp' };

// A static server for DIST: /x/ → x/index.html, query strings ignored (the page scripts read them).
export function serve(dist) {
  const srv = createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
    let file = join(dist, path);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv)));
}

// One page: problems as strings ([] = fine).
export async function checkPage(browser, url, visible) {
  const page = await browser.newPage({ viewport: viewportFor(visible) });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.split('\n')[0]));
  try {
    await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
    await page.waitForTimeout(1500); // page scripts apply URL state on load; /browse/ then loads its rest rows
    const leaked = await page.evaluate(() =>
      [...document.querySelectorAll('[hidden]')]
        .filter((el) => getComputedStyle(el).display !== 'none')
        .map((el) => `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(' ')[0]}` : ''}`),
    );
    // Layout (2026-11-29: every category ranking was 1,738 px wide in a 1,200 px box for 3 days and every sweep
    // passed: T-391 put class `more` on the rows past the phone cap, and the global `.more { display: inline-flex }`
    // link style turned them into flex boxes). A table row or cell that a global rule took out of table layout, and
    // at desktop width a table that no longer fits its box, fail the page.
    const layout = await page.evaluate((desktop) => {
      const out = [];
      const name = (el) => `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(' ')[0]}` : ''}`;
      const off = [...document.querySelectorAll('table tr, table td, table th')].filter((el) => {
        const d = getComputedStyle(el).display;
        return d !== 'none' && d !== (el.tagName === 'TR' ? 'table-row' : 'table-cell');
      });
      if (off.length) out.push(`${off.length} table row(s)/cell(s) out of table layout (${name(off[0])} is display: ${getComputedStyle(off[0]).display})`);
      if (desktop) {
        const wide = [...document.querySelectorAll('.table-wrap')].filter((w) => w.offsetParent && w.scrollWidth > w.clientWidth + 4);
        if (wide.length) out.push(`${wide.length} table(s) wider than their box at desktop width (${wide[0].scrollWidth} px in ${wide[0].clientWidth} px)`);
      }
      return out;
    }, page.viewportSize().width >= 1100);
    const problems = errors.map((e) => `JS error: ${e}`);
    if (leaked.length) problems.push(`${leaked.length} [hidden] element(s) still shown (${[...new Set(leaked)].slice(0, 3).join(', ')})`);
    problems.push(...layout);
    if (visible) {
      const p = await visibleProblem(page, visible);
      if (p) problems.push(p);
    }
    return problems;
  } catch (err) {
    return [`did not load: ${String(err?.message ?? err).split('\n')[0]}`];
  } finally {
    await page.close();
  }
}

// The site pages in the smoke suite (no XML or text files), one visit per path+visible pair.
export function sitePages(list = scenarios()) {
  const pages = new Map();
  for (const s of list.filter((x) => x.target === 'site' && x.html !== false && (x.status ?? 200) === 200)) {
    const key = `${s.path} ${JSON.stringify(s.visible ?? null)}`;
    if (!pages.has(key)) pages.set(key, s);
  }
  return [...pages.values()];
}

// A problem that is only a navigation timeout (the page or a script on it was slow once).
export const TIMEOUT_RE = /^did not load: page\.goto: Timeout \d+ms exceeded/;
export const isTimeout = (problem) => TIMEOUT_RE.test(problem);

// Every page against BASE, 4 tabs at once → ["<path> (<id>): <problem>", ...]
export async function runPages(base, pages) {
  const { chromium } = await playwright();
  const browser = await launch(chromium, 60_000);
  const bad = [];
  const todo = [...pages];
  try {
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let s = todo.shift(); s; s = todo.shift()) {
          let found = await checkPage(browser, base + s.path, s.visible);
          // A page that only timed out is visited once more (R-20261130-11, R-20261202-4: a lone 60 s goto timeout
          // on a page that answers in 0.2 s opened a SEVERE redo each time). Two timeouts in a row stay a finding.
          if (found.length && found.every(isTimeout)) found = await checkPage(browser, base + s.path, s.visible);
          for (const p of found) bad.push(`${s.path} (${s.id}): ${p}`);
        }
      }),
    );
  } finally {
    await browser.close();
  }
  return bad.sort();
}

// --live: the same checks on the live site, throttled by the QA level (qa-level.mjs): every 30 min at high, every
// 6 h at normal. Each sweep is a watch row (op sweep) the level counts; a failure is a severe redo item.
const SWEEP_EVERY_MIN = { high: 30, normal: 360 };

// A refresh.yml run that started under 2 h ago and has not finished is a deploy on its way: a change merged with its
// own smoke scenario (R-20261129-13: the Services tab, merged 09:49, scenario failed live until the build ended)
// is not on the live site yet, so a sweep now reads "not shipped" as "broken". Older runs are stuck, not pending.
export const DEPLOY_WINDOW_MIN = 120;
export function deployPending(runs, now = Date.now()) {
  return runs.some((r) => r.status !== 'completed' && now - Date.parse(r.createdAt) < DEPLOY_WINDOW_MIN * 60000);
}

// A problem that only says THIS machine had no network (R-20261130-23/24/25: the Mac was offline during a sweep, every
// page "did not load: net::ERR_INTERNET_DISCONNECTED") is not a finding about the site. Name resolution and timeouts
// stay findings: those can be the site's own outage.
export const OFFLINE_RE = /net::ERR_(INTERNET_DISCONNECTED|NETWORK_CHANGED)\b/;
export function offlineOnly(bad) {
  return bad.length > 0 && bad.every((b) => OFFLINE_RE.test(b));
}

async function liveSweep(ifDue) {
  const { currentLevel } = await import('./qa-level.mjs');
  const { level } = currentLevel();
  const last = readJsonl('watches.jsonl').filter((e) => e.op === 'sweep').at(-1);
  const age = last ? (Date.now() - Date.parse(last.at)) / 60000 : Infinity;
  if (ifDue && age < SWEEP_EVERY_MIN[level] - 2) {
    console.log(`check-ui live: not due (QA level ${level}: every ${SWEEP_EVERY_MIN[level]} min, last ${Math.round(age)} min ago)`);
    return 0;
  }
  // unreadable run list (null) → sweep as before; the next sweep after the deploy checks the new build
  const runs = JSON.parse(gh(['run', 'list', '-R', 'your-org/ops', '--workflow', 'refresh.yml', '--limit', '5', '--json', 'status,createdAt']) ?? '[]');
  if (deployPending(runs)) {
    console.log('check-ui live: deferred, a refresh deploy is still running (the next sweep checks the new build)');
    return 0;
  }
  const pages = sitePages();
  const bad = await runPages(BASE.site, pages);
  // a browser that cannot start is not a site finding: say so, record nothing (the next sweep tries again)
  if (bad.length && bad.every((b) => /browser install failed|could not run|Executable doesn't exist/.test(b))) {
    console.log(`check-ui live: browser unavailable: ${bad[0]}`);
    return 0;
  }
  // an offline runner: record nothing (the next sweep tries again) and raise no redo
  if (offlineOnly(bad)) {
    console.log(`check-ui live: this machine was offline (${bad.length} page(s) with ${bad[0].match(OFFLINE_RE)[0]}): not a site finding`);
    return 0;
  }
  appendJsonl('watches.jsonl', { op: 'sweep', id: 'site:live', failed: bad.slice(0, 20) });
  if (bad.length) {
    spawnSync('node', [join(ROOT, 'scripts/quality/quality.mjs'), 'redo', 'add', '--to', 'shift', '--kind', 'watch', '--severe',
      '--sig', `sweep:${[...new Set(bad.map((b) => b.split(' ')[0]))].slice(0, 3).join('+')}`,
      '--found', `live browser sweep: ${bad.length} problem(s): ${bad.slice(0, 3).join('; ')}`.slice(0, 300),
      '--evidence', `${BASE.site} via scripts/quality/check-ui.mjs --live`,
      '--fix', 'fix the cause on the live site (revert the merge that broke it if visitors are hurt), keep check-ui green'], { stdio: 'ignore' });
  }
  console.log(`check-ui live: ${pages.length} pages, ${bad.length} problem(s) (QA level ${level})${bad.length ? `\n${bad.slice(0, 10).join('\n')}` : ''}`);
  return bad.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--live')) process.exit(await liveSweep(process.argv.includes('--if-due')));
  const dist = process.argv[2] ?? join(ROOT, 'site/dist');
  if (!existsSync(join(dist, 'index.html'))) {
    console.error(`check-ui: no built site in ${dist}`);
    process.exit(1);
  }
  const pages = sitePages();
  const srv = await serve(dist);
  const bad = await runPages(`http://127.0.0.1:${srv.address().port}`, pages);
  srv.close();
  console.log(`check-ui: ${pages.length} pages in headless Chromium, ${bad.length} problem(s)`);
  if (bad.length) {
    console.error(bad.join('\n'));
    process.exit(1);
  }
}
