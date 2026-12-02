#!/usr/bin/env node
// QA intensity that follows the evidence (the owner 2026-11-22: more supervision and testing at first, less on its own once
// stable). No model decides it: the level is a fold of what the checks found.
//   qa-level.mjs status                 → `QA LEVEL high|normal · why`
//   qa-level.mjs raise --why TEXT       → back to high now (an escape a person found, an incident)
//   qa-level.mjs sample-plus --exclude "<autograde SAMPLE line>"   → at high, the supervisor's extra runs to judge
// high while EITHER holds: under 3 days since the last escape, or under 10 clean checks since it.
// An escape: a post-deploy watch check or a live sweep that failed (watches.jsonl), or a raise (qa-level.jsonl).
// A clean check: a watch check or a sweep with nothing failed. A new escape raises the level again at once.
// What the level changes (agent-team/quality.md "QA level"): watch.mjs checks at +15 min/+1/+6/+24 h instead of
// +1/+24 h, and sweeps the live site in a browser every 30 min instead of every 6 h; the supervisor judges up to 6
// runs instead of 2 and uses each changed page in a browser.
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, readJsonl } from './lib.mjs';

export const STABLE_DAYS = 3;
export const STABLE_CHECKS = 10;

// events: watches.jsonl + qa-level.jsonl rows; now: ms. → { level, why, last }
export function qaLevel(watchRows, raiseRows, now = Date.now()) {
  // a check before its deploy was live (live: false) tested the old site: it is neither an escape nor clean
  const checks = watchRows.filter((e) => (e.op === 'check' || e.op === 'sweep') && e.live !== false).map((e) => ({ at: Date.parse(e.at), bad: (e.failed ?? []).length > 0 }));
  const escapes = [...checks.filter((c) => c.bad).map((c) => c.at), ...raiseRows.filter((r) => r.op === 'raise').map((r) => Date.parse(r.at))].filter(Number.isFinite);
  if (!escapes.length) return { level: 'normal', why: 'no escape on record', last: null };
  const last = Math.max(...escapes);
  const days = (now - last) / 864e5;
  const clean = checks.filter((c) => c.at > last && !c.bad).length;
  const lastRaise = raiseRows.filter((r) => r.op === 'raise' && Date.parse(r.at) === last).at(-1);
  const what = lastRaise ? `raise: ${lastRaise.why}` : 'a failed check';
  const since = `last escape ${new Date(last).toISOString().slice(0, 16)}Z (${what}), ${days.toFixed(1)} d and ${clean} clean checks since`;
  if (days < STABLE_DAYS || clean < STABLE_CHECKS) return { level: 'high', why: `${since}; normal after ${STABLE_DAYS} d and ${STABLE_CHECKS} clean checks`, last };
  return { level: 'normal', why: since, last };
}

export const currentLevel = (now = Date.now()) => qaLevel(readJsonl('watches.jsonl'), readJsonl('qa-level.jsonl'), now);

// At high the supervisor judges more than autograde's SAMPLE of 2: up to MAX more working shift runs since its last
// run whose links name the live site (what visitors get), newest first. runs: runs.jsonl rows; exclude: run ids.
export function samplePlus(runs, exclude, max = 4) {
  const lastSup = runs.filter((r) => r.routine === 'supervisor').at(-1)?.at ?? '';
  return runs
    .filter((r) => r.routine === 'shift' && r.at > lastSup && !exclude.has(r.run_id))
    .filter((r) => (r.links ?? []).some((l) => /^https:\/\/(?:[a-z0-9-]+\.)?archestack\.com\//.test(l)))
    .reverse()
    .slice(0, max);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  const o = args(process.argv.slice(3));
  if (cmd === 'sample-plus') {
    // `qa-level.mjs sample-plus --exclude "<SAMPLE line>"`: prints nothing at normal
    const l = currentLevel();
    if (l.level !== 'high') process.exit(0);
    const exclude = new Set(String(o.exclude ?? '').match(/[a-z-]+(?:-s\d)?@\S+/g) ?? []);
    const extra = samplePlus(readJsonl('runs.jsonl'), exclude);
    console.log(`SAMPLE+ (QA level high: judge these too, each changed page used in a browser) ${extra.map((r) => `${r.run_id} ${r.links.find((x) => /archestack\.com\//.test(x))}`).join(' | ') || 'none'}`);
    process.exit(0);
  }
  if (cmd === 'raise') {
    if (!o.why) {
      console.error('qa-level.mjs raise --why TEXT');
      process.exit(2);
    }
    appendJsonl('qa-level.jsonl', { op: 'raise', why: String(o.why).slice(0, 200) });
  } else if (cmd !== 'status') {
    console.error('qa-level.mjs status | raise --why TEXT');
    process.exit(2);
  }
  const l = currentLevel();
  console.log(`QA LEVEL ${l.level} · ${l.why}`);
}
