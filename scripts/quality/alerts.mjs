#!/usr/bin/env node
// Watchdog alerts become work. tick.mjs writes them to STATE/ALERT.md, and only STATUS.md (published by the
// supervisor) and a macOS notification showed them: when the supervisor itself was down (2026-11-20..22) the
// alert "EVOLVE-MISSING ... the supervisor did not run it" stood for 53 h and no shift saw it.
//   node scripts/quality/alerts.mjs     (the shift start gate runs it before printing the redo queue)
// Each alert line `- KEY text` opens one severe redo item to the shift team, signature alert:KEY, unless an item with
// that signature is already open or done (never bumped: an alert repeats every tick while its cause stands).
// PROTECTED-DRIFT and PATCH are the owner's (guard wiring, protected proposals) and stay out.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJsonl, ROOT, STATE } from './lib.mjs';

const KEN_ONLY = new Set(['PROTECTED-DRIFT', 'PATCH']);

// ALERT.md text → [{ key, text }] the team owns.
export function teamAlerts(md) {
  return md
    .split('\n')
    .map((l) => l.match(/^- ([A-Z][A-Z0-9-]+) (.+)$/))
    .filter(Boolean)
    .map(([, key, text]) => ({ key, text: text.slice(0, 250) }))
    .filter((a) => !KEN_ONLY.has(a.key));
}

// Signatures with a redo item not closed (open, done, escalated: the same fold as quality.mjs redoItems).
export function liveSigs(events) {
  const sig = new Map();
  for (const e of events) {
    if (e.op === 'open') sig.set(e.id, e.sig);
    else if (e.op === 'close') sig.delete(e.id);
  }
  return new Set(sig.values());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = join(STATE, 'ALERT.md');
  const alerts = existsSync(file) ? teamAlerts(readFileSync(file, 'utf8')) : [];
  const live = liveSigs(readJsonl('redo.jsonl'));
  let opened = 0;
  for (const a of alerts) {
    const sig = `alert:${a.key}`;
    if (live.has(sig)) continue;
    spawnSync('node', [join(ROOT, 'scripts/quality/quality.mjs'), 'redo', 'add', '--to', 'shift', '--kind', 'system', '--severe', '--sig', sig,
      '--found', `watchdog alert ${a.key}: ${a.text}`, '--evidence', file,
      '--fix', 'find why the alert stands and fix the cause (a routine that did not run: run its gate by hand, e.g. `agent-team-gate.sh supervise`, read the output), then redo done with the evidence'], { stdio: 'ignore' });
    opened++;
  }
  console.log(alerts.length ? `alerts: ${alerts.length} standing, ${opened} new redo item(s)` : 'alerts: none');
}
