#!/usr/bin/env node
// What the Claude seat was spent on, from Claude Code transcripts (~/.claude/projects/**/*.jsonl):
// the agent team (sessions of the archestack-autopilot-20m routine) vs hq sessions vs everything else.
//   node scripts/seat-usage.mjs <since ISO> [until ISO]
// Usage is weighted at API list prices so models compare; on 2026-10-21 three readings of the usage
// card agreed on about $13 of that per 1% of the weekly window (PCT_USD). The content runner's
// `claude -p` calls keep no transcript (--no-session-persistence): about $0.04 an entry on top.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PCT_USD, price, usd } from './usage-lib.mjs';

const since = Date.parse(process.argv[2]);
const until = process.argv[3] ? Date.parse(process.argv[3]) : Date.now();
if (Number.isNaN(since) || Number.isNaN(until)) {
  console.error('usage: seat-usage.mjs <since ISO> [until ISO]');
  process.exit(2);
}

function* transcripts(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* transcripts(p);
    else if (e.name.endsWith('.jsonl') && statSync(p).mtimeMs >= since) yield p;
  }
}

// A team session names its work in `G claim <key>` (role-ux-14, T-294) or the duty that `take` gave it.
function label(lines) {
  const text = lines.join('\n');
  const duty = /\\nDUE ([a-z0-9-]+)|"DUE ([a-z0-9-]+)/.exec(text);
  if (duty) return `duty ${duty[1] ?? duty[2]}`;
  const claim = /agent-team-gate\.sh claim (role-[a-z]+|[A-Z]-\d+|\d+)/.exec(text);
  return claim ? claim[1].replace(/^role-/, 'role ') : '-';
}

const sessions = [];
for (const file of transcripts(join(homedir(), '.claude', 'projects'))) {
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const seen = new Set();
  const s = { file, cost: 0, turns: 0, start: '' };
  for (const line of lines) {
    const j = JSON.parse(line);
    const ts = Date.parse(j.timestamp);
    if (j.type !== 'assistant' || !j.message?.usage || !(ts >= since && ts <= until)) continue;
    if (seen.has(j.message.id)) continue;
    seen.add(j.message.id);
    s.cost += usd(j.message.usage, price(j.message.model));
    s.turns += 1;
    s.start ||= j.timestamp;
  }
  if (!s.turns) continue;
  // A subagent (<session>/subagents/*.jsonl, e.g. the Studio harness generator a shift starts) belongs to its parent.
  const parent = file.replace(/\/subagents\/[^/]+\.jsonl$/, '.jsonl');
  const head =
    parent === file || !existsSync(parent)
      ? lines
      : readFileSync(parent, 'utf8').split('\n').filter(Boolean);
  const team = head.slice(0, 5).some((l) => l.includes('archestack-autopilot-20m'));
  s.kind = team ? 'team' : file.includes('archestack-hq') ? 'hq' : 'other';
  s.label = team ? `${parent === file ? '' : 'sub '}${label(head)}` : '';
  sessions.push(s);
}

const sum = (list) => list.reduce((a, s) => a + s.cost, 0);
const pct = (cost) => `${(cost / PCT_USD).toFixed(1)}%`;
for (const kind of ['team', 'hq', 'other']) {
  const list = sessions.filter((s) => s.kind === kind);
  console.log(
    `${kind}: ${list.length} sessions, $${sum(list).toFixed(2)} ≈ ${pct(sum(list))} of the week`,
  );
}
const team = sessions
  .filter((s) => s.kind === 'team')
  .sort((a, b) => a.start.localeCompare(b.start));
for (const s of team)
  console.log(
    `  ${s.start.slice(5, 16)}  ${s.label.padEnd(24)} $${s.cost.toFixed(2).padStart(5)}  ${s.turns} turns`,
  );
