// Shared helpers of the agent team's quality loop (agent-team/quality.md).
// State lives outside git (the owner 2026-10-16: the repo must not grow per run), in one folder:
//   runs.jsonl grades.jsonl redo.jsonl lessons.jsonl proposals.jsonl watches.jsonl sent.jsonl tasks-added.jsonl
//   STOP (pauses every Archestack routine) · STATUS.md · runs/<routine>/*.md · metrics/*.md · archive/<YYYY-MM>/*.jsonl
// Readers only see the live files; `rotate` moves lines older than WINDOW_DAYS to archive/, so the cost of
// reading state stays flat as history grows.
/* global fetch, AbortSignal, setTimeout */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const STATE = process.env.AGENT_TEAM_QUALITY ?? join(homedir(), '.local/state/archestack-hq/quality');
export const LOCKS = process.env.AGENT_TEAM_LOCKS ?? '/tmp/archestack-agent-team';
export const WINDOW_DAYS = 35;

// One answer to "is this report the owner's own interactive session, not an agent shift?": the label he or his Claude session types
// (owner, owner-session..., claude). Cost grading, the lead's cost signal and the run's routine all use it (R-20261129-2, -14, -16:
// each one more label graded as a shift: 218, 189 and 229 calls).
export const isOwnerSession = (who) => /^(owner(-session)?|claude)\b/.test(who ?? '');
export const p = (f) => join(STATE, f);
export const stopped = () => existsSync(p('STOP'));

export function readJsonl(f) {
  if (!existsSync(p(f))) return [];
  return readFileSync(p(f), 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}

export function appendJsonl(f, rec) {
  mkdirSync(dirname(p(f)), { recursive: true });
  appendFileSync(p(f), JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n');
}

export function writeState(f, text) {
  mkdirSync(dirname(p(f)), { recursive: true });
  writeFileSync(p(f), text);
}

const pad = (n) => String(n).padStart(2, '0');
// The Mac's local time (Asia/Ho_Chi_Minh), like the rest of the agent team's scripts.
export function local(d = new Date()) {
  return {
    day: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    hhmm: `${pad(d.getHours())}${pad(d.getMinutes())}`,
    hour: d.getHours(),
  };
}

export function newRunId(routine, slot) {
  const { day, hhmm } = local();
  return `${routine}${slot ? `-s${slot}` : ''}@${day}T${hhmm}`;
}

// Parses `--key value` flags; `-` means "read stdin"; bare words are positionals.
export function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-') o.stdin = true;
    else if (a.startsWith('--')) {
      const k = a.slice(2).replace(/-(.)/g, (_, c) => c.toUpperCase());
      const v = argv[i + 1] === undefined || argv[i + 1].startsWith('--') ? true : argv[++i];
      o[k] = o[k] === undefined ? v : [].concat(o[k], v);
    } else o._.push(a);
  }
  return o;
}

export const median = (xs) => {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : null;
};

// gh-archestack with a hard cap; never throws, returns null on any failure (the cloud is optional for grading).
export function gh(argv, timeout = 60_000) {
  if (process.env.QUALITY_OFFLINE) return null;
  try {
    return execFileSync('gh-archestack', argv, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

// One GET with a 15 s timeout and one retry after a jittered pause (CLAUDE.md: every network call is capped).
export async function get(url) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
      const body = /text|xml|json/.test(res.headers.get('content-type') ?? '') ? await res.text() : '';
      return { status: res.status, body, ms: 0 };
    } catch (e) {
      if (attempt === 2) return { status: 0, body: '', error: String(e?.message ?? e) };
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
    }
  }
  return { status: 0, body: '' };
}

// What a visitor reads on our page, for the render-bug check (R-20261129-19): scripts, styles and tags (a ">" inside a
// quoted attribute does not end a tag) are dropped, and so is the text of a link to another site, which is a listed
// project's own words (an issue title that says NaN) and not something we rendered.
export const visibleText = (html) =>
  html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<a\s(?:"[^"]*"|'[^']*'|[^'">])*href="https?:\/\/(?!(?:www\.)?archestack\.com[/"])[^"]*"(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?<\/a>/gi, ' ')
    .replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g, ' ');

// A value from the gitignored .env (the gate runs node without --env-file).
export function envValue(k) {
  if (process.env[k]) return process.env[k];
  try {
    return readFileSync(join(ROOT, '.env'), 'utf8').match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.replace(/^["']|["']$/g, '') ?? null;
  } catch {
    return null;
  }
}

// Workers errors and requests for one script over the last `hours` (Cloudflare GraphQL analytics);
// null when unreadable (no token, network): unreadable is never a finding.
export async function workerErrors(script, hours = 1) {
  const token = envValue('CLOUDFLARE_API_TOKEN');
  if (!token || process.env.QUALITY_OFFLINE) return null;
  const h = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  try {
    const acc = await fetch('https://api.cloudflare.com/client/v4/accounts', { headers: h, signal: AbortSignal.timeout(15_000) }).then((r) => r.json());
    const a = acc.result?.[0]?.id;
    if (!a) return null;
    const n = new Date();
    const s = new Date(n - hours * 36e5);
    const query = 'query($a:String!,$s:Time!,$n:Time!,$w:String!){viewer{accounts(filter:{accountTag:$a}){workersInvocationsAdaptive(limit:1,filter:{datetime_geq:$s,datetime_leq:$n,scriptName:$w}){sum{requests errors}}}}}';
    const r = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST', headers: h, signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ query, variables: { a, s: s.toISOString(), n: n.toISOString(), w: script } }),
    }).then((x) => x.json());
    const sum = r.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive?.[0]?.sum;
    return sum ? { requests: sum.requests, errors: sum.errors } : { requests: 0, errors: 0 };
  } catch {
    return null;
  }
}
