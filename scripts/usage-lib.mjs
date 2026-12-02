// Token and cost reading of Claude Code transcripts (~/.claude/projects/**/*.jsonl), shared by scripts/seat-usage.mjs (what the seat
// was spent on) and scripts/quality/effectiveness.mjs (tokens per session, as a number the graded agents do not write).
// Tier B (config/protected.json): effectiveness.mjs imports it, so it is fenced with it. No I/O at import time.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PCT_USD = 13;
// $ per million tokens: input, output, cache read, cache write 5 min, cache write 1 h
export const PRICE = {
  opus: [4, 20, 0.2, 5, 8],
  sonnet: [2, 10, 0.2, 2.5, 4],
  haiku: [0.1, 0.5, 0.01, 0.125, 0.2],
  fable: [10, 50, 0.25, 12.5, 20],
};
export const price = (model = '') => PRICE[Object.keys(PRICE).find((k) => model.includes(k)) ?? 'opus'];
export const usd = (u, p) => {
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = (u.cache_creation_input_tokens ?? 0) - w1h;
  const tokens = [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, w5m, w1h];
  return tokens.reduce((sum, n, i) => sum + (n ?? 0) * p[i], 0) / 1e6;
};

/** The folder Claude Code keeps the transcripts of sessions whose cwd is `cwd`. */
export const projectDir = (cwd, home = homedir()) => join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));

/**
 * Usage of one transcript: every assistant message once (a message is written once per content block, so dedupe by message id),
 * optionally only those inside [since, until] (ms). `tools` counts tool_use blocks by name; `bash` collects Bash commands
 * (what a session did, read from the harness's own record).
 */
export function transcriptUsage(file, { since = 0, until = Infinity, subagents = true } = {}) {
  const r = { turns: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0, weighted: 0, model: null, start: '', tools: {}, bash: [] };
  if (!existsSync(file)) return null;
  const seen = new Set();
  const files = [file];
  const sub = file.replace(/\.jsonl$/, '');
  if (subagents && existsSync(`${sub}/subagents`)) {
    // a subagent's transcript belongs to its parent session
    for (const f of readdirSyncSafe(`${sub}/subagents`)) if (f.endsWith('.jsonl')) files.push(`${sub}/subagents/${f}`);
  }
  for (const f of files) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) continue;
      let j;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      const ts = Date.parse(j.timestamp);
      const m = j.message;
      if (j.type !== 'assistant' || !m?.usage || !m.id || !(ts >= since && ts <= until) || seen.has(m.id)) continue;
      seen.add(m.id);
      const u = m.usage;
      r.turns += 1;
      r.input += u.input_tokens ?? 0;
      r.cacheWrite += u.cache_creation_input_tokens ?? 0;
      r.cacheRead += u.cache_read_input_tokens ?? 0;
      r.output += u.output_tokens ?? 0;
      r.cost += usd(u, price(m.model));
      r.model = m.model ?? r.model;
      r.start ||= j.timestamp;
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type !== 'tool_use') continue;
        r.tools[c.name] = (r.tools[c.name] ?? 0) + 1;
        if (c.name === 'Bash') r.bash.push(String(c.input?.command ?? ''));
      }
    }
  }
  // One number to compare sessions of one model: input-token equivalents (cache write 1.25x, cache read 0.1x, output 5x).
  r.weighted = Math.round(r.input + 1.25 * r.cacheWrite + 0.1 * r.cacheRead + 5 * r.output);
  return r;
}

import { readdirSync } from 'node:fs';
function readdirSyncSafe(d) {
  try {
    return readdirSync(d);
  } catch {
    return [];
  }
}
