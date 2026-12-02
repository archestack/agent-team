#!/usr/bin/env node
/* global document, getComputedStyle, innerWidth, localStorage, fetch, AbortSignal */
// The phone check of docs/skills/verify-site-change-on-phones.md as one command (T-378 part 2): the same
// numbers the skill asks for, on real mobile emulation, so a site PR body pastes this output instead of
// describing a hand check.
//   node scripts/quality/verify-site.mjs [TARGET] [--paths /,/jobs/] [--widths 412,375] [--no-dark]
//   pnpm verify:site [TARGET] ...
// TARGET: a URL (default: the live site, SITE_URL) or a built site folder (e.g. site/dist, served locally).
// Per page, width and colour scheme it measures:
//   FAIL  a header link another element covers (hit-test at the link's centre)
//   FAIL  horizontal scroll (scrollWidth > innerWidth)
//   FAIL  the header bar wrapped (visible items do not share one row)
//   FAIL  the page did not load (non-200)
//   info  controls under 36 px tall and text under 12 px (counted, first selectors named: decide each by hand)
// Exit 1 on any FAIL; the markdown table goes to stdout.
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE, launch, playwright } from './watch.mjs';
import { serve } from './check-ui.mjs';

export const WIDTHS = [412, 375];
export const HEADER_ROW_SLACK = 14; // px: items in one row differ in height, their centres do not differ more

// Pages that carry every layout of the site; the project page comes from the sitemap (a hard-coded one rots).
export function defaultPaths(sitemapXml) {
  const locs = [...String(sitemapXml).matchAll(/<loc>https?:\/\/[^/]+(\/[^<]*)<\/loc>/g)].map((m) => m[1]);
  const project = locs.find((p) => /\/projects\/[^/]+\/$/.test(p));
  return ['/', '/best-of-ai/', ...(project ? [project] : []), '/jobs/', '/about/', '/rising/', '/browse/'];
}

// One measurement (what `measure` returns in the page) → problems as short strings ([] = fine).
export function problemsOf(m) {
  const out = [];
  if (m.status !== 200) out.push(`HTTP ${m.status}`);
  const covered = m.covered ?? [];
  if (covered.length) out.push(`header link covered: ${covered.slice(0, 3).join(', ')}`);
  // mobile emulation widens innerWidth to fit overflowing content, so the device width is the reference
  const device = m.width ?? m.innerWidth;
  if (m.scrollWidth > device) out.push(`sideways scroll ${m.scrollWidth} > ${device}`);
  if (m.headerSpread > HEADER_ROW_SLACK) out.push(`header wraps (rows ${m.headerSpread} px apart)`);
  return out;
}

// All rows → { table: markdown, failures: n }
export function report(rows) {
  const lines = ['| page | view | result | small controls | small text |', '| --- | --- | --- | --- | --- |'];
  let failures = 0;
  for (const r of rows) {
    const p = problemsOf(r.m);
    failures += p.length;
    const names = (xs) => (xs.n ? `${xs.n} (${xs.first.slice(0, 2).join(', ')})` : '0');
    lines.push(`| ${r.path} | ${r.width} ${r.scheme} | ${p.length ? `FAIL: ${p.join('; ')}` : 'OK'} | ${names(r.m.smallControls ?? { n: 0 })} | ${names(r.m.smallText ?? { n: 0 })} |`);
  }
  return { table: lines.join('\n'), failures };
}

// Runs in the page: only what the skill's steps 2 and 3 read.
function measure() {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const label = (el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.split(' ')[0]}` : ''}`;
  const covered = [];
  for (const l of document.querySelectorAll('.site-header a')) {
    const r = l.getBoundingClientRect();
    if (!r.width || r.right > innerWidth) continue;
    const cx = r.left + r.width / 2;
    const row = l.closest('.scroll-row')?.getBoundingClientRect();
    if (row && (cx < row.left || cx > row.right)) continue; // scrolled out of its row: not tappable, not covered
    const e = document.elementFromPoint(cx, r.top + r.height / 2);
    if (!l.contains(e)) covered.push(`${l.textContent.trim().slice(0, 20)} by ${e ? label(e) : 'nothing'}`);
  }
  // row 1 only: the nav is meant to be a second, scrolling row on phones
  const bar = [...document.querySelectorAll('.header-bar > *')].filter((el) => visible(el) && el.tagName !== 'NAV');
  const centres = bar.map((el) => {
    const r = el.getBoundingClientRect();
    return r.top + r.height / 2;
  });
  const controls = [...document.querySelectorAll('button, input, select, summary, a.more, a.ulink')].filter((el) => visible(el) && el.getBoundingClientRect().height < 36);
  const small = [];
  for (const el of document.querySelectorAll('main *')) {
    if (small.length > 2000) break;
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (visible(el) && parseFloat(getComputedStyle(el).fontSize) < 12) small.push(el);
  }
  return {
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth,
    covered,
    headerSpread: centres.length ? Math.max(...centres) - Math.min(...centres) : 0,
    smallControls: { n: controls.length, first: [...new Set(controls.map(label))] },
    smallText: { n: small.length, first: [...new Set(small.map(label))] },
  };
}

export async function verify(base, paths, widths, schemes) {
  const { chromium } = await playwright();
  const browser = await launch(chromium, 60_000);
  const rows = [];
  try {
    for (const width of widths) {
      for (const scheme of schemes) {
        const ctx = await browser.newContext({ viewport: { width, height: 915 }, isMobile: true, hasTouch: true, colorScheme: scheme });
        await ctx.addInitScript((s) => localStorage.setItem('theme', s), scheme);
        for (const path of paths) {
          const page = await ctx.newPage();
          try {
            const res = await page.goto(base + path, { waitUntil: 'load', timeout: 60_000 });
            // the start-up animation (html.boot → booted) changes the layout viewport: measure after it
            await page.waitForFunction(() => document.documentElement.classList.contains('booted'), null, { timeout: 8000 }).catch(() => {});
            await page.waitForTimeout(500);
            rows.push({ path, width, scheme, m: { status: res?.status() ?? 0, width, ...(await page.evaluate(measure)) } });
          } catch (err) {
            rows.push({ path, width, scheme, m: { status: 0, width, scrollWidth: 0, innerWidth: width, covered: [`did not load: ${String(err?.message ?? err).split('\n')[0]}`] } });
          } finally {
            await page.close();
          }
        }
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  return rows;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const target = argv.find((a, i) => !a.startsWith('--') && !['--paths', '--widths'].includes(argv[i - 1])) ?? BASE.site;
  const widths = opt('--widths')?.split(',').map(Number) ?? WIDTHS;
  const schemes = argv.includes('--no-dark') ? ['light'] : ['light', 'dark'];
  let base = target.replace(/\/$/, '');
  let srv;
  if (!/^https?:\/\//.test(target)) {
    const dist = resolve(target);
    if (!existsSync(join(dist, 'index.html')) || !statSync(dist).isDirectory()) {
      console.error(`verify-site: no built site in ${dist}`);
      process.exit(2);
    }
    srv = await serve(dist);
    base = `http://127.0.0.1:${srv.address().port}`;
  }
  let paths = opt('--paths')?.split(',');
  if (!paths) {
    const res = await fetch(`${base}/sitemap.xml`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    paths = defaultPaths(res?.ok ? await res.text() : '');
  }
  const rows = await verify(base, paths, widths, schemes);
  srv?.close();
  const { table, failures } = report(rows);
  console.log(`verify-site ${target} · ${paths.length} pages × ${widths.join('/')} px × ${schemes.join('+')}\n\n${table}\n\n${failures ? `${failures} FAIL` : 'all OK'} (small controls and small text are counts to judge by hand)`);
  process.exit(failures ? 1 : 0);
}
