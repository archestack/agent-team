#!/usr/bin/env node
// May an agent-team shift start? (the owner 2026-11-12: no token-share pacing; every tick runs a full shift.)
//   node scripts/agent-team-pace.mjs <weekly %> <weekly resetsAt ISO> <5-hour %>
//   → "GO …"   full shift
//     "REST …" only when a window is full: past it the seat bills extra usage (money, the owner's call)
// History: 10-22 LEAN (ahead of a weekly line → smaller run), 11-12 SKIP (ahead → no run); both dropped
// the same day by the owner. The numbers come from the app's usage card (mcp__ccd_session_mgmt__get_usage).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const FULL = 98;

// --limit-log <dir> (R-20261123-8): <dir> holds the tick's session logs (tick/runs/*.log). When the seat is out of its window the
// session's whole output is one line, "You've hit your weekly limit · resets Nov 25 at 9am (Asia/Saigon)". The content-runner
// reading below can be days old, so the gate used to start a 3-minute session every tick until then (25 sessions, 48% no-op in 12 h).
// The newest log decides: that line (a work log that merely quotes it is long) and the reset not yet passed → REST; else GO.
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RESET_RE = /resets\s+(?:([A-Za-z]{3})[a-z]*\s+(\d{1,2})\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i;
/** First moment after `ref` (epoch ms) that the wall clock in the message's zone reads the stated time; null when it cannot be read. */
function resetAfter(text, ref) {
  const m = RESET_RE.exec(text);
  if (!m) return null;
  try {
    const [, mon, day, hh, mm = '0', ap, tz] = m;
    const hour = (Number(hh) % 12) + (ap.toLowerCase() === 'pm' ? 12 : 0);
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    const parts = (t) => Object.fromEntries(fmt.formatToParts(t).map((p) => [p.type, p.value]));
    const wall = (t) => { const p = parts(t); return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute); };
    const at = (y, mo, d) => { const guess = Date.UTC(y, mo, d, hour, Number(mm)); return guess - (wall(guess) - guess); };
    const r = parts(ref);
    const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : +r.month - 1;
    if (month < 0) return null;
    let t = at(+r.year, month, mon ? Number(day) : +r.day);
    if (t <= ref) t = mon ? at(+r.year + 1, month, Number(day)) : at(+r.year, month, +r.day + 1);
    return Number.isFinite(t) ? t : null;
  } catch { return null; }
}
if (process.argv[2] === '--limit-log') {
  const dir = process.argv[3];
  const now = Number(process.env.PACE_NOW ?? Date.now());
  try {
    const newest = readdirSync(dir).filter((f) => f.endsWith('.log')).sort().at(-1);
    const text = newest ? readFileSync(join(dir, newest), 'utf8') : '';
    const hit = text.length < 600 ? /You.ve hit your (\w[\w -]*?) limit/.exec(text) : null;
    if (hit) {
      const logged = statSync(join(dir, newest)).mtimeMs;
      const until = resetAfter(text, logged) ?? logged + 36e5; // a message we cannot read holds one hour, never forever
      if (until > now) {
        console.log(`REST seat limit: ${hit[1]} limit hit, resets ${new Date(until).toISOString().slice(0, 16)}Z (no session started: it would only print this line)`);
        process.exit(0);
      }
    }
  } catch { /* no tick logs on this machine */ }
  console.log('GO (no seat limit in the newest session log)');
  process.exit(0);
}

// --seat <dir>: no numbers from the app (a launchd tick has no usage tool). <dir> holds the content runner's run
// records (content-local.sh, $BASE/runs/*.ndjson); a line with `seat` is the seat as a model call last saw it:
// { at, seat: { five_hour, seven_day } }, each window { utilization 0..1, resetsAt epoch s }.
// Usage only grows until a window resets, so an old reading is a floor: full then and not reset yet = full now.
if (process.argv[2] === '--seat') {
  const dir = process.argv[3];
  let last = null;
  try {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ndjson'))) {
      for (const line of readFileSync(join(dir, f), 'utf8').trimEnd().split('\n').slice(-50)) {
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (r.seat && (!last || r.at > last.at)) last = r;
      }
    }
  } catch { /* no runner on this machine */ }
  if (!last) process.exit(2);
  const now = Number(process.env.PACE_NOW ?? Date.now());
  const pct = (w) => Math.round((w?.utilization ?? 0) * 100);
  const { five_hour: h5, seven_day: d7 } = last.seat;
  const full = [h5, d7].some((w) => w && pct(w) >= FULL && w.resetsAt * 1000 > now);
  console.log(`${full ? 'REST' : 'GO'} week ${pct(d7)}% · 5h ${pct(h5)}% (seat as read ${String(last.at).slice(0, 16)}Z${full ? ', window full, extra usage would bill' : ''})`);
  process.exit(0);
}
const [weekly, resetsAt, fiveHour] = process.argv.slice(2);
const w = Number(weekly);
const h = Number(fiveHour ?? 0);
if (!Number.isFinite(w) || !Number.isFinite(h) || Number.isNaN(Date.parse(resetsAt))) {
  console.error('usage: agent-team-pace.mjs <weekly %> <weekly resetsAt ISO> <5-hour %>');
  process.exit(2);
}
const verdict = h >= FULL || w >= FULL ? 'REST' : 'GO';
console.log(`${verdict} week ${w}% · 5h ${h}%${verdict === 'REST' ? ' (window full, extra usage would bill)' : ''}`);
