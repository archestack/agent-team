#!/usr/bin/env node
// What a routine session costs before it does any work (token-cost duty, the owner 2026-11-23: "each session start now costs 8-10% of the tokens").
// No model: reads the tick state (each run's session id) and the session transcripts Claude Code writes.
//   first  = context of the first model call: Claude Code's own prompt and tools, CLAUDE.md files, MEMORY.md, the MCP list, the tick prompt
//   start  = context of the third call: the first plus what the opening calls printed (`G start` for a shift)
//   turns, weighted = model calls of the whole session and their tokens priced like autograde (in + 0.1 cached + 5 out)
// Usage: node scripts/agent-team-start-tokens.mjs [--since YYYY-MM-DDTHH:MM] [--until …] [--last N]   (times UTC, as the tick records them)
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const since = opt('since', '1970');
const until = opt('until', '9999');
const last = Number(opt('last', 20));
const TICK = process.env.TICK_STATE ?? join(homedir(), '.local/state/archestack-hq/tick');
const PROJECTS = process.env.CLAUDE_PROJECTS ?? join(homedir(), '.claude/projects/-Users-you-dev-archestack-hq');
const ROUTINES = ['archestack-autopilot-20m', 'archestack-supervisor', 'archestack-studio', 'archestack-scout'];

const median = (xs) => { const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const k = (n) => (n === null ? 'n/a' : `${(n / 1000).toFixed(1)}k`);

/** One session's start and total cost from its transcript lines. @param {string} text */
export function sessionCost(text) {
  const seen = new Set();
  const calls = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    const m = j.type === 'assistant' ? j.message : null;
    if (!m?.usage || seen.has(m.id)) continue;
    seen.add(m.id);
    calls.push(m.usage);
  }
  const ctx = (u) => (u ? u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens : null);
  const weighted = calls.reduce((a, u) => a + u.input_tokens + u.cache_creation_input_tokens + 0.1 * u.cache_read_input_tokens + 5 * u.output_tokens, 0);
  return { first: ctx(calls[0]), start: ctx(calls[2]), turns: calls.length, weighted: Math.round(weighted) };
}

if (process.argv[1]?.endsWith('agent-team-start-tokens.mjs')) {
  for (const r of ROUTINES) {
    const f = join(TICK, `${r}.json`);
    if (!existsSync(f)) continue;
    const runs = (JSON.parse(readFileSync(f, 'utf8')).runs ?? []).filter((x) => x.startedAt >= since && x.startedAt < until && x.status !== 'running').slice(-last);
    const costs = runs.map((x) => join(PROJECTS, `${x.sessionId}.jsonl`)).filter(existsSync).map((p) => sessionCost(readFileSync(p, 'utf8'))).filter((c) => c.turns);
    if (!costs.length) { console.log(`${r}: no finished sessions in the window`); continue; }
    const pick = (key) => median(costs.map((c) => c[key]));
    console.log(`${r}: ${costs.length} sessions · median first ${k(pick('first'))} · after start ${k(pick('start'))} · ${pick('turns')} calls · ${k(pick('weighted'))} weighted`);
  }
}
