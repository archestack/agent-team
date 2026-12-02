#!/usr/bin/env node
// Continuous health probe, no model (EXPECTATIONS.md E2): GET each target in config/probe.json, one line per run in the state folder's
// health-probe.jsonl. The tick calls it every 3 minutes; it runs at most every `everyMin` (15) minutes. The 12 h cycle flags a probe
// that is missing, stale (over 30 minutes) or failing; the watchdog alerts after two failing runs in a row.
//   probe.mjs [--force] [--config file]
// Tier B (config/protected.json): the tick runs it unattended and the grader reads its numbers. The targets (config/probe.json) are Tier A.
/* global fetch, AbortSignal */
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { appendJsonl, args, p, readJsonl, ROOT } from './lib.mjs';

/** One target's result: ok when it answered 200 (redirects count as failures, like the Studio cron) and holds the expected string. */
export async function check(t, timeoutMs = 10000, fetcher = fetch) {
  const t0 = Date.now();
  try {
    const res = await fetcher(t.url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'archestack-health-probe' } });
    const text = t.contains ? await res.text() : (await res.body?.cancel(), '');
    const ok = res.status === 200 && (!t.contains || text.includes(t.contains));
    return { name: t.name, ok, status: res.status, ms: Date.now() - t0, ...(ok ? {} : { why: res.status !== 200 ? `HTTP ${res.status}` : `missing "${t.contains}"` }) };
  } catch (e) {
    return { name: t.name, ok: false, status: 0, ms: Date.now() - t0, why: e?.name ?? 'error' };
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const o = args(process.argv.slice(2));
  const cfg = JSON.parse(readFileSync(typeof o.config === 'string' ? o.config : join(ROOT, 'config/probe.json'), 'utf8'));
  const due = () => {
    const last = readJsonl('health-probe.jsonl').at(-1);
    return o.force || !last || Date.now() - Date.parse(last.at) >= (cfg.everyMin ?? 15) * 60000 - 30000;
  };
  if (!due()) process.exit(0);
  // Two ticks starting together both saw "due" and wrote two lines (15 of 15 probes on 2026-11-19 came in pairs), so one blip counted as
  // two failing runs in the watchdog. mkdir is atomic: the loser leaves; a lock older than 2 minutes is a crashed probe and is taken over.
  const lock = p('probe.lock');
  try {
    mkdirSync(lock);
  } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs < 120000) process.exit(0);
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
    } catch {
      process.exit(0);
    }
  }
  process.on('exit', () => rmSync(lock, { recursive: true, force: true }));
  if (!due()) process.exit(0);
  const results = await Promise.all(cfg.targets.map((t) => check(t, cfg.timeoutMs)));
  const failing = results.filter((r) => !r.ok);
  appendJsonl('health-probe.jsonl', { ok: failing.length === 0, failing: failing.map((r) => `${r.name}: ${r.why}`), p95_ms: results.map((r) => r.ms).sort((a, b) => a - b).at(-1), n: results.length });
  console.log(failing.length ? `probe: ${failing.length} of ${results.length} failing: ${failing.map((r) => `${r.name} ${r.why}`).join('; ')}` : `probe: ${results.length} of ${results.length} ok`);
}
