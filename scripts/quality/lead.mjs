#!/usr/bin/env node
// The lead (the owner 2026-11-28): the facts a thinking coordinator session works from, and the queue it directs the other agents with.
// Why: in 7 days 39% of 384 runs ended "Advanced: none" on blockers nobody removed, while effectiveness.mjs (which judges a session
// by its edits) said 0% no-op. Here a run is judged by its OUTCOME, and what stays stuck across runs becomes a signal. No model is
// called in this file: the coordinator reads the signals for free and starts the `archestack-lead` session only when they change
// (agent-team/lead.md is what that session does with them).
//   lead.mjs signals [--json]        the stuck signals now
//   lead.mjs brief                   writes <STATE>/lead/brief.md (<= 6 KB) and prints it
//   lead.mjs actionable [--reason R] "GO <why>" | "IDLE nothing actionable (lead owns the queue)": may a slot-only shift start?
//   lead.mjs rolescan                "RUN" | "SKIP <why>": does a shift still scan its hour's role (shift.md 2f)?
//   lead.mjs assign add --to shift|studio --item <id> --brief "<what, done-when, why it earns>" [--priority n] [--force: skip the duplicate check]
//   lead.mjs assign list [--all] | take --slot N [--to shift] | done <id> --evidence <url> | drop <id> --why <text>
//   lead.mjs idea add --title T --buyer "<url or quote>" --payout "<PayPal|Wise|wire|USDT>" --test "<one-shift first-dollar test>" --kill "<n> by YYYY-MM-DD" --check "<a1>; <a2>; <a3>"
//   lead.mjs idea seen "<base project, mechanic, buyer in words>"   BEFORE any research: the earlier verdicts these words run into
//   lead.mjs idea verdict --idea I --verdict failed|dropped|parked|passed --why "<evidence>" --keys "phrase; phrase" [--reopen "<what would reopen it>"] [--src "<file or URL>"]
//   lead.mjs idea verdicts   the whole verdict book (agent-team/idea-verdicts.jsonl, in git)
//   lead.mjs idea list [--all] | vet <id> pass|fail --why "<evidence>" [--human] | kill|keep <id> --why "<evidence>"
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCKS, ROOT, STATE, appendJsonl, args, gh, isOwnerSession, p, readJsonl } from './lib.mjs';
import { boardSource, boardText } from '../board-text.mjs';

const H = 36e5;
const readJsonFile = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
const FILE = 'lead/assignments.jsonl';
const REPO = () => process.env.ARCHESTACK_EFF_ROOT ?? ROOT; // the selftest's throwaway root, like effectiveness.mjs
const TICK_DIR = () => process.env.TICK_STATE || join(homedir(), '.local/state/archestack-hq/tick');
export const LIMITS = { windowH: 24, lastRuns: 12, streak: 3, share: 0.3, minRuns: 4, cited: 3, blockers: 6, redoRound: 3, redoDays: 7, prAgeH: 6, prRedH: 24, humanDays: 3, idleSlots: 3, idleH: 6, takenH: 6, roleScanH: 6, leaks: 2, adoptH: 12, adoptMax: 2, emptyH: 1, moneyMax: 2, moneyEveryD: 7, ideaVetWeek: 2, ideaBuildMax: 1, ideaKillGraceD: 3 };

// ---- outcome of one run (runs.jsonl row) ----
/** The cost of a run in the units effectiveness.mjs uses (usage-lib: input + 0.1 cache read + 5 output; a run row has no cache-write count). */
export const weighted = (t) => (t ? Math.round((t.in ?? 0) + 0.1 * (t.cached ?? 0) + 5 * (t.out ?? 0)) : 0);
const PR_LINK = /github\.com\/archestack\/[\w.-]+\/pull\/\d+/;
/**
 * Pure: { outcome: 'moved' | 'noop', blockers: [...] }. A no-op says "Advanced: none", or skipped / changed nothing and names no merged
 * pull request. Blockers are what the text cites: `studio#713`, `#1142`, `N-118`, `T-361`, `owner`, `guard`.
 */
export function outcome(run) {
  const did = String(run?.did ?? '');
  const merged = /\bmerged\b/i.test(did) && (run?.links ?? []).some((l) => PR_LINK.test(l));
  // the structured result decides when the report has one; the prose is read only for rows written without it
  const thin = run?.result ? run.result === 'no-change' : /(^|[·;:.]\s*)(did:\s*)?(skipped|no change)\b/i.test(did);
  const noop = /advanced:\s*none/i.test(did) || (thin && !merged);
  // a lead's own claim ("Expect: gone blocker:#1607 @+6h") names the blocker it watches, not one that holds it (#1625, 2026-11-30)
  const text = `${run?.item ?? ''} ${did}`.replace(/\bExpect:[^·]*/gi, ' ').replace(/\b(blocker|redo|miss|job|pr|pr-red):\S+/gi, ' ');
  const b = new Set();
  for (const m of text.matchAll(/\b(?:(studio|hq|mcp)\s*)?(?:PR\s*#?|#)(\d{2,5})\b/gi)) b.add(`${(m[1] ?? 'hq').toLowerCase()}#${m[2]}`);
  for (const m of text.matchAll(/\b([NT]-\d+)\b/g)) b.add(m[1]);
  if (/\b(waits?|waiting|wait)\s+(on|for)\s+owner\b|\bken[- ](gated|only)\b|\bken'?s\s+(ok|answer|call|merge)\b/i.test(text)) b.add('owner');
  if (/\bguard\b/i.test(text)) b.add('guard');
  return { outcome: noop ? 'noop' : 'moved', blockers: [...b] };
}
const isShift = (r) => r.routine === 'shift' && !/^(lead|studio|scout)\b/i.test(r.who ?? '');
// a shift slot's run (run id shift-…) is a shift even when its WHO starts with lead (2026-12-09: shift-s1 reported as "lead s1" and was flagged for no Expect line)
export const isLead = (r) => !/^shift-/.test(String(r.run_id ?? '')) && (r.routine === 'lead' || /^lead\b/i.test(r.who ?? ''));

// ---- the lead's own claims, judged by the machine (the owner 2026-11-29: "who checks the reviewer?") ----
export const LEAD_RULE_SINCE = '2026-11-28T20:00:00Z'; // lead runs before this predate the Expect/Detector lines
const EXPECT = /Expect:\s*(?:noop\s*(<=|>=)\s*(\d+)\s*%|permoved\s*(<=|>=)\s*(\d+)\s*k|gone\s+([\w:#.@/+-]+))\s*@\s*\+(\d+)\s*h/gi;
/** Pure: the `Expect: noop<=20% @+6h` | `permoved<=800k @+6h` | `gone <signal key> @+6h` lines of the lead's runs -> [{ run_id, at, due, hours, kind, op, value, key, text }]. */
export function predictions(runs = []) {
  const out = [];
  for (const r of runs.filter(isLead)) for (const m of String(r.did ?? '').matchAll(EXPECT)) {
    const hours = Number(m[6]);
    out.push({ run_id: r.run_id, at: r.at, hours, due: Date.parse(r.at) + hours * H, text: m[0].replace(/\s+/g, ' '), kind: m[5] ? 'gone' : m[1] ? 'noop' : 'permoved', op: m[1] ?? m[3] ?? null, value: Number(m[2] ?? m[4] ?? 0), key: m[5] ?? null });
  }
  return out;
}
/** Pure: each prediction whose time has come, judged on the runs between the claim and its due time (noop, permoved) or on the signals now (gone) -> [{ ...p, pass, actual }]. */
export function judged({ runs = [], sigs = [], nowMs = Date.now() }) {
  const cmp = (op, a, v) => (op === '<=' ? a <= v : a >= v);
  return predictions(runs).filter((p) => nowMs >= p.due).map((p) => {
    const t = outcomeTable(runs.filter((r) => !isLead(r)), p.due, p.hours);
    if (p.kind === 'noop') { const a = t.runs ? Math.round((100 * t.noop) / t.runs) : 0; return { ...p, actual: `${a}% of ${t.runs} runs`, pass: cmp(p.op, a, p.value) }; }
    if (p.kind === 'permoved') { const a = t.perMoved === null ? null : Math.round(t.perMoved / 1e3); return { ...p, actual: a === null ? 'nothing moved' : `${a}k`, pass: a !== null && cmp(p.op, a, p.value) }; }
    const there = sigs.some((s) => s.key === p.key); return { ...p, actual: there ? 'still there' : 'gone', pass: !there };
  });
}
/** Pure: lead sessions (run ids up to `#n`) since LEAD_RULE_SINCE whose reports give no Expect line or no `Detector:` line -> [{ base, at, lack }]. */
export function vagueLeads(runs = [], since = LEAD_RULE_SINCE) {
  const by = new Map();
  for (const r of runs.filter((x) => isLead(x) && x.at > since)) { const b = String(r.run_id).split('#')[0]; by.set(b, [...(by.get(b) ?? []), r]); }
  const out = [];
  for (const [base, rs] of by) {
    const txt = rs.map((r) => r.did ?? '').join('\n'); const lack = [];
    if (!new RegExp(EXPECT.source, 'i').test(txt)) lack.push('an Expect line');
    if (!/Detector:\s*(https?:\/\/\S+|[\w-]+#\d+|none,\s*\S)/i.test(txt)) lack.push('a Detector line');
    if (lack.length) out.push({ base, at: rs[0].at, lack });
  }
  return out;
}

/** Pure: the outcome table of the runs in [nowMs - hours, nowMs]: counts, weighted tokens per outcome, tokens per moved item. */
export function outcomeTable(runs, nowMs = Date.now(), hours = LIMITS.windowH, agoH = 0) {
  const since = new Date(nowMs - (hours + agoH) * H).toISOString(); const until = new Date(nowMs - agoH * H).toISOString();
  const t = { hours, runs: 0, moved: 0, noop: 0, tokensMoved: 0, tokensNoop: 0 };
  for (const r of runs) {
    if (!(r.at > since) || (agoH && r.at > until) || r.routine === 'supervisor') continue;
    const o = outcome(r).outcome;
    t.runs++; t[o]++; t[o === 'noop' ? 'tokensNoop' : 'tokensMoved'] += weighted(r.tokens);
  }
  t.perMoved = t.moved ? Math.round((t.tokensMoved + t.tokensNoop) / t.moved) : null;
  return t;
}
const k = (n) => `${Math.round(n / 1000)}k`;
export const outcomeLine = (t) => `Outcome ${t.hours} h: ${t.runs} runs, ${t.moved} moved, ${t.noop} no-op (${t.runs ? Math.round((100 * t.noop) / t.runs) : 0}%) · ${k(t.tokensNoop)} weighted tokens on no-ops of ${k(t.tokensMoved + t.tokensNoop)} · ${t.perMoved === null ? 'nothing moved' : `${k(t.perMoved)} per moved item`}`;

// ---- the assignment queue (an event log; the queue is its fold) ----
/** Pure: assignments.jsonl -> [{ id, to, item, brief, priority, status: open|taken|done|dropped, slot, at }]. A take with no `done` for takenH is open again. */
export function foldAssignments(recs, nowMs = Date.now()) {
  const m = new Map();
  for (const e of recs) {
    if (e.op === 'add' && e.id) m.set(e.id, { id: e.id, to: e.to ?? 'shift', item: e.item, brief: e.brief ?? '', priority: Number(e.priority ?? 1), status: 'open', at: e.at, expect: e.expect ?? null, check: e.check ?? null });
    const it = m.get(e.id);
    if (!it || e.op === 'add') continue;
    if (e.op === 'take') Object.assign(it, { status: 'taken', slot: e.slot ?? null, takenAt: e.at, job: e.job ?? null });
    // the coordinator's answer when the taking job died (killed, lost): open again once; a second death drops it for the lead
    if (e.op === 'release') { it.releases = (it.releases ?? 0) + 1; Object.assign(it, it.releases >= 2 ? { status: 'dropped', why: `two sessions died on it (${e.why ?? ''})` } : { status: 'open', slot: null, retaken: true }); }
    if (e.op === 'done') Object.assign(it, { status: 'done', evidence: e.evidence ?? null, doneAt: e.at });
    if (e.op === 'drop') Object.assign(it, { status: 'dropped', why: e.why ?? null });
    // the lead's verdict, not the assignee's report, says whether an assignment worked (FN HQ decisions ledger, 2026-11-28)
    if (e.op === 'verdict') Object.assign(it, { verdict: e.verdict, verdictWhy: e.why ?? null });
  }
  // a take by a coordinator job ends with that job (release / drop above); only a hand session's take expires by age
  for (const it of m.values()) if (it.status === 'taken' && !it.job && nowMs - Date.parse(it.takenAt) > LIMITS.takenH * H) Object.assign(it, { status: 'open', slot: null, retaken: true });
  return [...m.values()];
}
/** Pure: what the lead still owes a verdict on (done or dropped, none yet; a check date not reached waits) and what failed before, newest last. */
export function verdictsDue(items, nowMs = Date.now()) {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return { due: items.filter((x) => ['done', 'dropped'].includes(x.status) && !x.verdict && !(x.check && x.check > today)), failed: items.filter((x) => x.verdict === 'failed').slice(-3), vague: items.filter((x) => ['open', 'taken'].includes(x.status) && !x.expect) };
}
/** Pure: the open assignments for `to`, most urgent first (priority, then age). */
export const openAssignments = (items, to = null) => items.filter((x) => x.status === 'open' && (!to || x.to === to)).sort((a, b) => a.priority - b.priority || String(a.at).localeCompare(String(b.at)));
export const assignments = (nowMs = Date.now()) => foldAssignments(readJsonl(FILE), nowMs);
const locked = (fn) => {
  const lock = p('lead/.lock'); mkdirSync(dirname(lock), { recursive: true });
  for (let i = 0; i < 50; i++) { try { mkdirSync(lock); break; } catch { spawnSync('sleep', ['0.1']); if (i === 49) rmdirSync(lock); } }
  try { return fn(); } finally { try { rmdirSync(lock); } catch { /* already free */ } }
};
/** Pure: the open or taken assignment that already names one of the T-/F- ids in `item` (A-20261128-3 repeated A-1's features), or null. */
export const workIds = (s) => String(s ?? '').match(/\b(?:[TF]-\d+|R-\d{8}-\d+)\b/g) ?? [];
export function duplicateOf(items, item) {
  const ids = workIds(item);
  return items.find((x) => ['open', 'taken'].includes(x.status) && ids.some((id) => new RegExp(`\\b${id}\\b`).test(`${x.item} ${x.brief}`))) ?? null;
}
export function assignAdd({ to = 'shift', item, brief, priority = 1, expect = null, check = null, force = false }) {
  if (!['shift', 'studio'].includes(to) || !item || !brief) throw new Error('assign add --to shift|studio --item <id> --brief "<what, done-when, why it earns>"');
  const dup = force ? null : duplicateOf(assignments(), item);
  if (dup) throw new Error(`${dup.id} [${dup.status}] already covers ${item}: drop it first or pass --force`);
  return locked(() => {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const id = `A-${day}-${readJsonl(FILE).filter((e) => e.op === 'add' && String(e.id).startsWith(`A-${day}-`)).length + 1}`;
    appendJsonl(FILE, { op: 'add', id, to, item: String(item), brief: String(brief).slice(0, 600), priority: Number(priority) || 1, ...(expect ? { expect: String(expect).slice(0, 200) } : {}), ...(/^\d{4}-\d{2}-\d{2}$/.test(String(check)) ? { check: String(check) } : {}) });
    return id;
  });
}
/** A job's own assignments (the owner 2026-11-29): the open A- ids its reason names, taken by id; a job naming none takes none. -> [items]. */
export const assignTakeIds = ({ slot, job = '' }) => locked(() => {
  const ids = new Set(String(job).match(/\bA-\d{8}-\d+\b/g) ?? []);
  const mine = assignments().filter((x) => x.status === 'open' && ids.has(x.id));
  for (const x of mine) appendJsonl(FILE, { op: 'take', id: x.id, slot: String(slot ?? ''), ...(process.env.ARCHESTACK_JOB ? { job: Number(process.env.ARCHESTACK_JOB) } : {}) });
  return mine;
});
/** The first open assignment for `to` becomes this slot's (one taker: the file lock). A session the owner starts by hand, with no job. */
export const assignTake = ({ slot, to = 'shift' }) => locked(() => {
  const next = openAssignments(assignments(), to)[0];
  if (next) appendJsonl(FILE, { op: 'take', id: next.id, slot: String(slot ?? ''), ...(process.env.ARCHESTACK_JOB ? { job: Number(process.env.ARCHESTACK_JOB) } : {}) });
  return next ?? null;
});
/** A coordinator job ended: the assignments it still holds are settled at once (no takenH wait). Died (killed, lost) -> released, open
 * again once; ended normally without `assign done|drop` -> dropped with that reason, for the lead. -> [{ id, op }]. */
export const assignEndJob = (jobId, died) => locked(() => {
  const out = [];
  for (const x of assignments()) {
    if (x.status !== 'taken' || Number(x.job) !== Number(jobId)) continue;
    appendJsonl(FILE, died ? { op: 'release', id: x.id, why: `job #${jobId} died` } : { op: 'drop', id: x.id, why: `job #${jobId} ended without assign done or drop` });
    out.push({ id: x.id, op: died ? 'release' : 'drop' });
  }
  return out;
});
export function assignClose(op, id, extra) {
  if (!assignments().some((x) => x.id === id)) throw new Error(`no assignment ${id}`);
  appendJsonl(FILE, { op, id, ...extra });
}

// ---- stuck signals (no model) ----
/** Pure: redo.jsonl -> [{ id, status, round, at, found }] (the fold of quality.mjs redoItems, kept here so this file stays Tier A). */
export function redoState(recs) {
  const m = new Map();
  for (const e of recs) {
    if (e.op === 'open' && e.id) m.set(e.id, { id: e.id, to: e.to, status: 'open', round: e.round ?? 1, at: e.at, found: String(e.found ?? '').slice(0, 140) });
    const it = m.get(e.id);
    if (!it || e.op === 'open') continue;
    if (e.op === 'bump') Object.assign(it, { status: 'open', round: e.round ?? it.round + 1, at: e.at });
    if (e.op === 'done') it.status = 'done';
    if (e.op === 'close') it.status = 'closed';
    if (e.op === 'escalate') Object.assign(it, { status: 'escalated', at: e.at });
  }
  return [...m.values()];
}
/** Pure: the "## Cần làm" lines of HUMAN-TASKS.md -> [{ key, date, text }] (a line opens with `- [ ] MM-DD · (T-123) …`). */
export function humanOpen(md = '', nowMs = Date.now()) {
  const out = []; let on = false;
  for (const l of md.split('\n')) {
    if (/^## /.test(l)) { on = /^## Cần làm/.test(l); continue; }
    const m = on && /^- \[ \] (\d\d)-(\d\d) · (.*)$/.exec(l);
    if (!m) continue;
    const y = new Date(nowMs).getUTCFullYear();
    let at = Date.UTC(y, Number(m[1]) - 1, Number(m[2]));
    if (at > nowMs + 864e5) at = Date.UTC(y - 1, Number(m[1]) - 1, Number(m[2]));
    out.push({ key: /\(([NT]-\d+)\)/.exec(m[3])?.[1] ?? createHash('sha256').update(m[3]).digest('hex').slice(0, 8), at, text: m[3].slice(0, 140) });
  }
  return out;
}
const ORDER = ['GATE', 'MISS', 'LEAD', 'BLOCKER', 'PR', 'NOOP', 'COST', 'MONEY', 'EMPTY', 'REDO', 'JOB', 'HIGH', 'HUMAN'];
/**
 * Pure: what is stuck -> [{ kind, key, evidence, since }], most urgent kind first. state: { runs, redo (redo.jsonl lines), jobs (finished
 * jobs of hq.db), prs ([{ repo, number, title, createdAt, green, draft }]), human (HUMAN-TASKS.md text), high (highRows), assignments }.
 */
// the owner 2026-11-29: 500k-1M priced tokens a session is too much. A budget per routine (priced units, weighted()); the lead owns the cut.
export const TOKEN_BUDGET = { shift: 300e3, lead: 200e3, supervisor: 120e3, studio: 400e3 };
export const COST_OVER = 1.15; // a session counts over only past the guard's report-only line (guard.mjs HARD 1.1 x) plus one report's tail
export const COST_H = 6; export const COST_MIN = 2; // a COST signal: at least COST_MIN sessions of one routine over budget in COST_H
const budgetKey = (r) => ({ 'autopilot-20m': 'shift' })[String(r ?? '').replace(/^archestack-/, '')] ?? String(r ?? '').replace(/^archestack-/, '');
/** An interactive session is the owner's direct ask run by hand (who "dev interactive", e.g. shift@2026-12-04T0942 llm-openai, 809k, #1705): his, not a shift's cost. */
const isInteractive = (who) => /\binteractive\b/i.test(who ?? '');
/** Pure: sessions (a run_id's #n reports summed) over their routine's TOKEN_BUDGET since `nowMs - hours`, biggest first. the owner's own and interactive sessions are his. */
export function costOver(runs = [], nowMs = Date.now(), hours = COST_H) {
  const by = new Map();
  for (const r of runs) {
    if (isOwnerSession(r.who) || isInteractive(r.who) || r.routine === 'owner' || !(Date.parse(r.at) >= nowMs - hours * H)) continue;
    const id = String(r.run_id ?? r.at).split('#')[0];
    const s = by.get(id) ?? { id, routine: budgetKey(r.routine), item: String(r.item ?? '').slice(0, 50), calls: 0, tokens: 0, cached: 0 };
    s.calls += r.calls ?? 0; s.tokens += weighted(r.tokens); s.cached += r.tokens?.cached ?? 0; by.set(id, s);
  }
  return [...by.values()].filter((s) => TOKEN_BUDGET[s.routine] && s.tokens > COST_OVER * TOKEN_BUDGET[s.routine]).sort((a, b) => b.tokens - a.tokens);
}
export function signals(state = {}, nowMs = Date.now()) {
  const L = LIMITS; const out = []; const iso = (ms) => new Date(ms).toISOString();
  const since = iso(nowMs - L.windowH * H);
  const day = (state.runs ?? []).filter((r) => r.at > since);
  const shifts = day.filter(isShift).slice(-L.lastRuns).map((r) => ({ r, o: outcome(r) }));
  let streak = 0; for (const x of [...shifts].reverse()) { if (x.o.outcome === 'noop') streak++; else break; }
  const noops = shifts.filter((x) => x.o.outcome === 'noop');
  if (streak >= L.streak || (shifts.length >= L.minRuns && noops.length / shifts.length > L.share)) out.push({ kind: 'NOOP', key: 'noop', evidence: `${noops.length} of the last ${shifts.length} shift runs moved nothing (the last ${streak} in a row); newest: ${String(noops.at(-1)?.r.did ?? '').slice(-120)}`, since: noops[0]?.r.at ?? iso(nowMs) });
  const cited = new Map(); const dated = new Set([...(state.high ?? []).filter((x) => x.kind === 'WAIT' || x.kind === 'BLOCKED').map((x) => x.id), ...(state.waiting ?? [])]);
  // a no-op run lists every row it looked at: a row whose only step is a dated read, or one marked `wait on:`, is waiting, not stuck (2026-11-28: T-394; 11-29: T-364)
  // a cited PR of a repo we read that is no longer open (merged or closed) is not stuck: 2026-12-03 blocker:#1660 stayed 'still there' after its merge, and the lead's claim on it was judged MISS
  const read = new Set((state.prs ?? []).map((p) => p.repo)); const open = new Set((state.prs ?? []).map((p) => `${p.repo}#${p.number}`));
  const gone = (b) => { const m = /^(\w+)#\d+$/.exec(b); return Boolean(m) && read.has(m[1]) && !open.has(b); };
  for (const r of day) { const o = outcome(r); if (o.outcome !== 'noop') continue; for (const b of o.blockers) if (!dated.has(b) && !gone(b)) cited.set(b, [...(cited.get(b) ?? []), r]); }
  // the most cited first, at most L.blockers: a no-op run lists every row it looked at, the ones repeated most are what holds the team
  for (const [b, rs] of [...cited].filter(([, rs]) => rs.length >= L.cited).sort((x, y) => y[1].length - x[1].length).slice(0, L.blockers)) out.push({ kind: 'BLOCKER', key: `blocker:${b}`, evidence: `${b} named by ${rs.length} no-op runs in ${L.windowH} h and still there (${rs.at(-1).run_id}: ${String(rs.at(-1).did).slice(-100)})`, since: rs[0].at });
  for (const it of redoState(state.redo ?? [])) {
    if (it.status === 'escalated' && it.at > iso(nowMs - L.redoDays * 24 * H)) out.push({ kind: 'REDO', key: `redo:${it.id}`, evidence: `${it.id} escalated at the loop limit, nobody owns it: ${it.found}`, since: it.at });
    else if (it.status === 'open' && it.round >= L.redoRound) out.push({ kind: 'REDO', key: `redo:${it.id}`, evidence: `${it.id} open at round ${it.round}: ${it.found}`, since: it.at });
  }
  const bad = new Map();
  for (const j of state.jobs ?? []) {
    if (!(j.ended_at > since)) continue;
    // unreported: the session ran and ended without its report, its last words are in the run log (coordinator.mjs sessionEnd)
    const cls = /^(killed|lost|unreported)$/.exec(j.note ?? '')?.[1] ?? (/no verdict line|no answer from the tick/.test(j.note ?? '') ? 'no-verdict' : null);
    if (cls) bad.set(`${j.routine}:${cls}`, [...(bad.get(`${j.routine}:${cls}`) ?? []), j]);
  }
  for (const [key, js] of bad) out.push({ kind: 'JOB', key: `job:${key}`, evidence: `${js.length} job(s) of ${key.replace(':', ' ended ')} in ${L.windowH} h (last #${js.at(-1).id}: ${String(js.at(-1).reason).slice(0, 80)})`, since: js[0].ended_at });
  // A red or cancelled PR nobody fixes is as stuck as a green one nobody merges: 9 sat 1-4 days unseen on 2026-12-03 (only green ones were flagged).
  for (const pr of state.prs ?? []) if (!pr.green && !pr.draft && nowMs - Date.parse(pr.createdAt) > L.prRedH * H) out.push({ kind: 'PR', key: `pr-red:${pr.repo}#${pr.number}`, evidence: `${pr.repo}#${pr.number} is red or cancelled and unmerged for ${Math.round((nowMs - Date.parse(pr.createdAt)) / H)} h: fix and merge it, or close it with the reason: ${String(pr.title).slice(0, 80)}`, since: pr.createdAt });
  for (const pr of state.prs ?? []) if (pr.green && !pr.draft && nowMs - Date.parse(pr.createdAt) > L.prAgeH * H) out.push({ kind: 'PR', key: `pr:${pr.repo}#${pr.number}`, evidence: `${pr.repo}#${pr.number} is green and unmerged for ${Math.round((nowMs - Date.parse(pr.createdAt)) / H)} h: ${String(pr.title).slice(0, 80)}`, since: pr.createdAt });
  for (const h of humanOpen(state.human ?? '', nowMs)) if (nowMs - h.at > L.humanDays * 24 * H) out.push({ kind: 'HUMAN', key: `human:${h.key}`, evidence: `waits on the owner ${Math.round((nowMs - h.at) / (24 * H))} days: ${h.text}`, since: iso(h.at) });
  const said = day.map((r) => `${r.item ?? ''} ${r.did ?? ''}`).join('\n');
  for (const row of state.high ?? []) if (row.kind === 'HIGH' && !new RegExp(`\\b${row.id}\\b`).test(said)) out.push({ kind: 'HIGH', key: `high:${row.id}`, evidence: `${row.id} [${row.state}] ${row.title}: no run named it in ${L.windowH} h`, since });
  const idle = (state.jobs ?? []).filter((j) => j.ended_at > iso(nowMs - L.idleH * H) && /nothing actionable/.test(j.note ?? ''));
  // work-driven shifts (no clock slot starts one): no shift job queued or running and none started in emptyH while no assignment is open
  const shiftJob = (j) => j.routine === 'archestack-autopilot-20m' && !/^qa /.test(j.reason ?? '');
  const lastStart = (state.jobs ?? []).filter(shiftJob).map((j) => j.started_at ?? '').sort().at(-1) ?? '';
  if (Array.isArray(state.active) && !state.active.some(shiftJob) && !(lastStart > iso(nowMs - L.emptyH * H)) && !openAssignments(state.assignments ?? []).length && idle.length < L.idleSlots)
    out.push({ kind: 'EMPTY', key: 'empty-queue', evidence: `no shift has named work (no duty due, no movable high row, no redo, assignment or inbox line) and none started in ${L.emptyH} h: the queue is yours to fill with assignments`, since: lastStart || iso(nowMs - L.emptyH * H) });
  if (idle.length >= L.idleSlots && !openAssignments(state.assignments ?? []).length) out.push({ kind: 'EMPTY', key: 'empty-queue', evidence: `${idle.length} shift slots in ${L.idleH} h found nothing actionable and no assignment is open: the queue is yours to fill`, since: idle[0].ended_at });
  const over = new Map(); for (const s of costOver(state.runs ?? [], nowMs)) over.set(s.routine, [...(over.get(s.routine) ?? []), s]);
  for (const [rt, ss] of over) if (ss.length >= COST_MIN) out.push({ kind: 'COST', key: `cost:${rt}`, evidence: `${ss.length} ${rt} sessions over the ${Math.round(TOKEN_BUDGET[rt] / 1e3)}k budget in ${COST_H} h: ${ss.slice(0, 3).map((s) => `${s.id} ${s.item} ${Math.round(s.tokens / 1e3)}k, ${s.calls} calls, ${s.calls ? Math.round(s.cached / s.calls / 1e3) : 0}k context`).join('; ')}. Levers: a smaller prompt, one theme per job, a subagent for wide reads, stop at the budget`, since: iso(nowMs - COST_H * H) });
  // the gate's own misses: a slot-only shift it let start on a reason that ended in a no-op (the owner 2026-11-29: he caught this, the machine must)
  const leaks = new Map();
  for (const x of gateLeaks({ prechecks: state.prechecks ?? [], runs: state.runs ?? [], nowMs })) leaks.set(x.kind, [...(leaks.get(x.kind) ?? []), x]);
  // the lead is checked too: a claim that came due and failed, a session that made no checkable claim or named no detector
  const pre = out.slice();
  for (const j of judged({ runs: state.runs ?? [], sigs: pre, nowMs }).filter((x) => !x.pass && nowMs - x.due < L.windowH * H)) out.push({ kind: 'MISS', key: `miss:${j.run_id}:${j.text}`, evidence: `the lead's ${j.run_id} said "${j.text}"; actual: ${j.actual}. Fix it another way or revert that change`, since: new Date(j.due).toISOString() });
  for (const v of vagueLeads((state.runs ?? []).filter((r) => r.at > since))) out.push({ kind: 'LEAD', key: `lead:${v.base}`, evidence: `${v.base} reported without ${v.lack.join(' and ')} (lead.md Close): nothing can check it`, since: v.at });
  for (const [kind, xs] of leaks) if (xs.length >= L.leaks) out.push({ kind: 'GATE', key: `gate:${kind}`, evidence: `the slot gate said GO on "${xs.at(-1).why}" ${xs.length} times in ${L.windowH} h and each run moved nothing (${xs.slice(-3).map((x) => x.run_id).join(', ')}): actionable() counts something a shift cannot move`, since: xs[0].at });
  out.push(...moneySignals(state.money, nowMs));
  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

// ---- the review every REVIEW_H (the owner 2026-11-28: "evaluate every 3 hours to keep improving; loosen it only once the numbers are good"; the owner 2026-11-29: a review every 2 h, still over 3 h windows) ----
export const REVIEW_H = 3; export const REVIEW_EVERY_H = 2; export const STEADY = { noop: 0.05, days: 2, minRuns: 6 }; // the owner 2026-11-28: under 5%, not 15%
const share = (t) => (t.runs ? t.noop / t.runs : 0);
/** Pure: is the team steady? Each of the last STEADY.days days had minRuns runs and a no-op share at or under STEADY.noop, and nothing is stuck on a no-op streak, a cited blocker or an unmerged green PR. Steady = the review loosens to the backstop. */
export function steady(runs = [], sigs = [], nowMs = Date.now()) {
  const days = Array.from({ length: STEADY.days }, (_, i) => outcomeTable(runs, nowMs, 24, 24 * i));
  const bad = sigs.filter((x) => ['NOOP', 'BLOCKER', 'PR', 'COST'].includes(x.kind)).length; // COST: a team over its token budget is not steady (the owner 2026-11-29)
  const ok = days.every((t) => t.runs >= STEADY.minRuns && share(t) <= STEADY.noop) && !bad;
  return { ok, why: `no-op share ${days.map((t) => `${Math.round(100 * share(t))}% of ${t.runs}`).join(', then ')} (day by day, newest first); ${bad} streak/blocker/PR/cost signal(s); steady = ${STEADY.days} days at or under ${STEADY.noop * 100}% with none` };
}
/** Pure: what the lead reviews: the last REVIEW_H against the REVIEW_H before, each run of the window, and what the lead itself changed last (to check it worked). */
export function reviewText(runs = [], sigs = [], nowMs = Date.now(), items = []) {
  const v = verdictsDue(items, nowMs);
  const now = outcomeTable(runs, nowMs, REVIEW_H); const before = outcomeTable(runs, nowMs, REVIEW_H, REVIEW_H); const st = steady(runs, sigs, nowMs);
  const since = new Date(nowMs - REVIEW_H * H).toISOString();
  const win = runs.filter((r) => r.at > since && r.routine !== 'supervisor' && !/^lead\b/i.test(r.who ?? ''));
  const mine = runs.filter((r) => /^lead\b/i.test(r.who ?? '')).slice(-3);
  return [
    `## Review of the last ${REVIEW_H} h (${st.ok ? 'steady: reviewed twice a day' : `not steady: reviewed every ${REVIEW_H} h`})`,
    outcomeLine(now), `before that: ${outcomeLine(before)}`, `Steady? ${st.ok ? 'yes' : 'no'}: ${st.why}`,
    ...(win.length ? win.slice(-8).map((r) => `- ${r.run_id} · ${r.who} · ${String(r.item).slice(0, 50)} · ${outcome(r).outcome} · ${Math.round(weighted(r.tokens) / 1e3)}k`) : ['- no run finished in the window']),
    'Your last changes (did the numbers above move the way you said?):',
    ...(mine.length ? mine.map((r) => `- ${r.run_id} · ${String(r.item).slice(0, 70)} · ${(r.links ?? []).slice(0, 2).join(' ')}`) : ['- none yet']),
    ...((() => { const j = judged({ runs, sigs, nowMs }).slice(-5); const open = predictions(runs).filter((p) => nowMs < p.due).slice(-3);
      return j.length || open.length ? ['Your claims, judged by the machine:', ...j.map((x) => `- ${x.pass ? 'PASS' : 'MISS'} ${x.run_id} "${x.text}" · actual ${x.actual}`), ...open.map((x) => `- due ${new Date(x.due).toISOString().slice(5, 16)} ${x.run_id} "${x.text}"`)] : []; })()),
    ...(v.due.length ? [`Assignments that came back, your verdict is owed (\`assign verdict <id> worked|failed --why\`):`, ...v.due.slice(-6).map((x) => `- ${x.id} [${x.status}] ${String(x.item).slice(0, 40)} · expected: ${x.expect ?? 'not said'} · ${String(x.evidence ?? x.why ?? '').slice(0, 90)}`)] : []),
    ...(v.failed.length ? ['Failed before (try another way, not the same again):', ...v.failed.map((x) => `- ${x.id} ${String(x.item).slice(0, 40)} · ${String(x.verdictWhy).slice(0, 100)}`)] : []),
    ...(v.vague.length ? [`Open with no expected outcome: ${v.vague.map((x) => x.id).join(' ')}`] : []),
  ];
}

// ---- when the coordinator starts a lead session ----
export const LEAD_EVERY_RUNS = 8; export const LEAD_GAP_MIN = 120; // at most 12 lead sessions a day (the owner 2026-11-29: a review every 2 h), however fast the picture changes
export const signalHash = (sigs) => createHash('sha256').update(sigs.map((s) => s.key).sort().join('|')).digest('hex').slice(0, 12);
/**
 * Pure: start a lead session? Only with something stuck: a signal key the last lead job did not see (the hash of the key set changed
 * and a key is new), or LEAD_EVERY_RUNS runs finished since. Never twice within LEAD_GAP_MIN. No signal = no session, zero tokens.
 */
export function leadTrigger({ signals: sigs = [], last = null, runsSince = 0, nowMs = Date.now(), tight = false }) {
  const hash = signalHash(sigs);
  // while the team is not steady the lead reviews every REVIEW_EVERY_H any window in which a run finished, stuck signal or not
  const review = tight && runsSince >= 1 && last?.at && nowMs - last.at >= REVIEW_EVERY_H * H ? { fire: true, hash, why: `review of the last ${REVIEW_H} h (${runsSince} runs, ${sigs.length} signal(s))` } : null;
  if (!sigs.length) return review ?? { fire: false, hash, why: 'no signal' };
  if (last?.at && nowMs - last.at < LEAD_GAP_MIN * 60e3) return { fire: false, hash, why: `a lead job was owed under ${LEAD_GAP_MIN} min ago` };
  // cost:lead never starts a lead session by itself: one would cost what the signal complains of (job #284, 2026-12-02); the 3 h review reads it
  const fresh = sigs.filter((s) => !(last?.keys ?? []).includes(s.key) && s.key !== 'cost:lead');
  if (hash !== (last?.hash ?? '') && fresh.length) return { fire: true, hash, why: `signals: ${fresh.slice(0, 3).map((s) => s.key).join(', ')}${fresh.length > 3 ? ` +${fresh.length - 3}` : ''}` };
  if (review) return review;
  if (runsSince >= LEAD_EVERY_RUNS) return { fire: true, hash, why: `${runsSince} runs since the last lead, still stuck: ${sigs.slice(0, 2).map((s) => s.key).join(', ')}` };
  return { fire: false, hash, why: 'nothing new' };
}

// ---- the money plan (the owner 2026-11-29): a milestone of config/money-plan.yaml that falls behind is the lead's to pull in ----
export const MONEY_STALE_H = 24;
/**
 * Pure: money.json (ops-push writes it on the Mac from src/ops/money.ts: each milestone's status, from data, no model) -> signals.
 * One per milestone that is behind, keyed by its id and the metrics that hold it, so the lead fires when a milestone falls behind or
 * what holds it changes, never again for the same state. A snapshot older than MONEY_STALE_H is a signal of its own (the reading stopped).
 * Not part of steady(): a milestone can be behind for months, and the 2-hourly review would spend on it every time.
 */
export function moneySignals(money, nowMs = Date.now()) {
  if (!money?.milestones) return [];
  const out = [];
  const at = Number(money.at ?? 0);
  if (nowMs - at > MONEY_STALE_H * H) out.push({ kind: 'MONEY', key: 'money:stale', evidence: `the money plan was last computed ${at ? new Date(at).toISOString().slice(0, 16) : 'never'}: pnpm ops:push on the Mac has not sent it for ${MONEY_STALE_H} h`, since: new Date(at).toISOString() });
  for (const m of money.milestones) {
    if (m.status !== 'behind') continue;
    const late = (m.needs ?? []).filter((n) => n.state === 'behind' || n.state === 'unknown');
    const est = `$${m.money?.low ?? '?'}-${m.money?.high ?? '?'}${m.money?.per === 'month' ? '/mo' : ' once'}`;
    const what = late.map((n) => `${n.metric} ${n.actual ?? '?'} of ${n.value}`).join('; ') || 'its outcome is not met';
    const ids = late.map((n) => n.metric).sort();
    out.push({ kind: 'MONEY', key: `money:${m.id}:${ids.join('+') || 'outcome'}`, evidence: `${m.id} ${m.name} (due ${m.date}, ${est}) is behind: ${what}${m.projected ? `; at today's rates ${m.projected}` : ''}. Assign the work that moves ${ids.join(', ') || 'it'}, or move the date in config/money-plan.yaml with the reason`, since: new Date(nowMs).toISOString() });
  }
  return out;
}

/**
 * Pure: the lead's own assignments for the money plan (the owner 2026-11-29: "the lead assigns work itself for the MONEY milestones that are late"), no model.
 * A milestone that is behind on a fresh snapshot becomes one shift assignment `money:<id>`, earliest due date first. Bounds, all from the
 * assignment log: one open or taken per milestone, a new one for the same milestone only moneyEveryD days after the last was added
 * (metrics move over weeks; a shift a day on the same number is waste), at most moneyMax open at once. A stale snapshot assigns nothing.
 * -> [{ item, brief, expect, check }].
 */
export function moneyWork({ money = null, items = [], nowMs = Date.now() }) {
  if (!money?.milestones || nowMs - Number(money.at ?? 0) > MONEY_STALE_H * H) return [];
  const mine = items.filter((x) => /^money:M\d+$/.test(x.item));
  let room = LIMITS.moneyMax - mine.filter((x) => ['open', 'taken'].includes(x.status)).length;
  const out = [];
  for (const m of [...money.milestones].filter((x) => x.status === 'behind').sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
    if (room <= 0) break;
    const prev = mine.filter((x) => x.item === `money:${m.id}`);
    if (prev.some((x) => ['open', 'taken'].includes(x.status) || nowMs - Date.parse(x.at) < LIMITS.moneyEveryD * 24 * H)) continue;
    const late = (m.needs ?? []).filter((n) => n.state === 'behind' || n.state === 'unknown');
    const what = late.map((n) => `${n.metric} ${n.actual ?? '?'} of ${n.value}`).join('; ') || 'its outcome is not met';
    const est = `$${m.money?.low ?? '?'}-${m.money?.high ?? '?'}${m.money?.per === 'month' ? '/mo' : ' once'}`;
    const tasks = (m.work ?? []).slice(0, 5).map((t) => `${t.id} (${t.status}) ${t.title}`).join('; ');
    const check = new Date(nowMs + LIMITS.moneyEveryD * 24 * H).toISOString().slice(0, 10);
    out.push({
      item: `money:${m.id}`,
      brief: `${m.id} ${m.name} (due ${m.date}, ${est}) is behind: ${what}${m.projected ? `; at today's rates ${m.projected}` : ''}. Move one of those numbers: ${tasks ? `take the open task that moves it most (${tasks}) or a better lever you find, ` : 'find the lever (ops board Money page, docs/revenue-and-traffic-plan.md), '}ship its first piece and write the number before it in the report. done-when: a merged or live change aimed at ${late.map((n) => n.metric).join(' or ') || m.id}, with the before number. Only a human can move it (money, accounts, the owner's words) -> \`assign drop --why\` naming the step, and add it to HUMAN-TASKS.md.`,
      expect: late.map((n) => `${n.metric} above ${n.actual ?? 0}`).join(', ') || `${m.id} outcome met`,
      check,
    });
    room -= 1;
  }
  return out;
}

// ---- the money-idea pipeline (the owner 2026-11-29): one agent files an idea, a DIFFERENT job vets it, a pass becomes a build with a kill check ----
const IDEAS = 'lead/ideas.jsonl';
export const IDEA_FIELDS = ['title', 'buyer', 'payout', 'test', 'kill', 'check'];
const DATE = /\b\d{4}-\d{2}-\d{2}\b/;
/** Pure: the fields of `idea add` -> what is missing or too vague to judge (empty = may be filed). */
export function ideaProblems(f = {}) {
  const v = (k) => (typeof f[k] === 'string' ? f[k].trim() : '');
  const out = IDEA_FIELDS.filter((k) => !v(k)).map((k) => `--${k} missing`);
  if (v('buyer') && !/https?:\/\/\S+|["“'][^"”']{8,}["”']/.test(v('buyer'))) out.push('--buyer needs an evidence URL or a quoted line from a real buyer');
  if (v('payout') && !/paypal|wise|wire|usdt|payoneer/i.test(v('payout'))) out.push('--payout must name how the money reaches the owner (PayPal, Wise, wire, USDT or Payoneer)');
  if (v('kill') && !(/\d/.test(v('kill').replace(DATE, '')) && DATE.test(v('kill')))) out.push('--kill needs a number and a YYYY-MM-DD date ("3 paid orders by 2026-12-20")');
  if (v('check') && v('check').split(/[;|\n]/).filter((x) => x.trim()).length < 3) out.push('--check needs the 3 idea-check answers separated by ";" (free alternative? named buyer? matters in 6 months?)');
  return out;
}
/**
 * Pure: ideas.jsonl (+ the assignment fold) -> [{ id, title, buyer, payout, test, kill, check, author, status, verdict, why, vetter, assignment }].
 * Status from the idea log: add -> proposed, vet -> passed|failed, kill|keep -> killed|kept. The assignments refine it: a proposed idea with an
 * open or taken `idea-vet:<id>` is vetting; a passed idea with any `idea-build:<id>` is building (assignment = that A- id).
 */
export function foldIdeas(recs = [], items = []) {
  const m = new Map();
  for (const e of recs) {
    if (e.op === 'add' && e.id) m.set(e.id, { id: e.id, at: e.at, ...Object.fromEntries(IDEA_FIELDS.map((k) => [k, e[k] ?? ''])), author: e.author ?? 'manual', status: 'proposed', verdict: null, why: null, vetter: null, assignment: null });
    const it = m.get(e.id);
    if (!it || e.op === 'add') continue;
    if (e.op === 'vet') Object.assign(it, { status: e.verdict === 'pass' ? 'passed' : 'failed', verdict: e.verdict, why: e.why ?? null, vetter: e.vetter ?? null });
    if (e.op === 'kill' || e.op === 'keep') Object.assign(it, { status: e.op === 'kill' ? 'killed' : 'kept', why: e.why ?? it.why });
  }
  for (const it of m.values()) {
    const build = items.filter((x) => x.item === `idea-build:${it.id}`).at(-1);
    if (build) it.assignment = build.id;
    if (it.status === 'proposed' && items.some((x) => x.item === `idea-vet:${it.id}` && ['open', 'taken'].includes(x.status))) it.status = 'vetting';
    if (it.status === 'passed' && build) it.status = 'building';
  }
  return [...m.values()];
}
/** Pure: why `vetter` may not vet `idea`, or null. The invariant: the author never grades its own idea (a hand session needs --human for a hand-filed one). */
export function ideaVetRefusal({ idea, vetter = 'manual', human = false }) {
  if (!idea) return 'no such idea';
  if (!['proposed', 'vetting'].includes(idea.status)) return `${idea.id} is ${idea.status}, already vetted`;
  if (vetter !== 'manual' && String(vetter) === String(idea.author)) return `job ${vetter} wrote ${idea.id}: a different session vets it (author != vetter)`;
  if (vetter === 'manual' && idea.author === 'manual' && !human) return `${idea.id} was filed by hand and this is a hand session: only the owner vets it, with --human`;
  return null;
}
/**
 * Pure: what the coordinator's self-repair does with the ideas, no model. -> { assign: [{ item, brief, expect, check }], kill: [{ id, why }] }.
 * (a) a proposed idea with no open vet assignment -> `idea-vet:<id>`, at most LIMITS.ideaVetWeek added in 7 days (any status counts);
 * (b) a passed idea with no build assignment -> `idea-build:<id>`, expect = its kill number, check = its kill date, at most ideaBuildMax open;
 * (c) a building idea whose check date passed with a failed verdict, or no verdict ideaKillGraceD days after it -> killed.
 */
export function ideaWork({ ideas = [], items = [], nowMs = Date.now() }) {
  const D = 24 * H; const today = new Date(nowMs).toISOString().slice(0, 10);
  const live = (x) => ['open', 'taken'].includes(x.status);
  const assign = []; const kill = [];
  let vetRoom = LIMITS.ideaVetWeek - items.filter((x) => /^idea-vet:/.test(x.item) && nowMs - Date.parse(x.at) < 7 * D).length;
  for (const it of ideas.filter((x) => x.status === 'proposed').sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if (vetRoom <= 0) break;
    assign.push({
      item: `idea-vet:${it.id}`,
      brief: `Vet money idea ${it.id} "${it.title}". You did NOT write it (author: ${it.author}); argue against it: try the free path (does a free tool or Claude already do this?), find a real buyer beyond "${String(it.buyer).slice(0, 120)}", check the payout reaches the owner (${String(it.payout).slice(0, 60)}), and whether it needs the owner only (money, accounts, a new public surface). Its test: ${String(it.test).slice(0, 160)}. done-when: \`node scripts/quality/lead.mjs idea vet ${it.id} pass|fail --why "<evidence URL or number>"\`.`,
      expect: `${it.id} vetted pass or fail`,
      check: null,
    });
    vetRoom -= 1;
  }
  let buildRoom = LIMITS.ideaBuildMax - items.filter((x) => /^idea-build:/.test(x.item) && live(x)).length;
  for (const it of ideas.filter((x) => x.status === 'passed').sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if (buildRoom <= 0) break;
    assign.push({
      item: `idea-build:${it.id}`,
      brief: `Build the smallest first-dollar test of money idea ${it.id} "${it.title}" (vetted: ${String(it.why ?? '').slice(0, 120)}): ${String(it.test).slice(0, 200)}. Payout: ${String(it.payout).slice(0, 60)}. Kill: ${it.kill}. done-when: the test is live and its number is read; a step only the owner can take -> \`assign drop --why\` naming it, and add it to HUMAN-TASKS.md.`,
      expect: String(it.kill),
      check: String(it.kill).match(DATE)?.[0] ?? null,
    });
    buildRoom -= 1;
  }
  for (const it of ideas.filter((x) => x.status === 'building')) {
    const b = items.find((x) => x.id === it.assignment);
    if (!b?.check || b.check >= today) continue;
    if (b.verdict === 'failed') kill.push({ id: it.id, why: `kill check ${b.check} missed: ${b.id} verdict failed (${String(b.verdictWhy ?? '').slice(0, 120)})` });
    else if (!b.verdict && nowMs - Date.parse(`${b.check}T00:00:00Z`) > LIMITS.ideaKillGraceD * D) kill.push({ id: it.id, why: `kill check ${b.check} passed ${LIMITS.ideaKillGraceD} days ago with no verdict on ${b.id}` });
  }
  return { assign, kill };
}
export const readIdeas = (items = []) => foldIdeas(readJsonl(IDEAS), items);
export function ideaAdd(f) {
  const bad = ideaProblems(f);
  if (bad.length) throw new Error(`refused: ${bad.join('; ')}`);
  return locked(() => {
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const id = `I-${day}-${readJsonl(IDEAS).filter((e) => e.op === 'add' && String(e.id).startsWith(`I-${day}-`)).length + 1}`;
    appendJsonl(IDEAS, { op: 'add', id, ...Object.fromEntries(IDEA_FIELDS.map((k) => [k, String(f[k]).trim().slice(0, 400)])), author: process.env.ARCHESTACK_JOB || 'manual' });
    return id;
  });
}
// ---- the verdict book (the owner 2026-12-03): every idea already judged is kept, so no research repeats one ----
// agent-team/idea-verdicts.jsonl, in git: one line per idea or class of idea already judged { id, at, idea, verdict, why, keys, reopen, src }.
// `keys` are lowercase phrases; an idea whose text holds one was judged before. `idea seen "<words>"` is run BEFORE any research,
// `idea add` refuses a failed or dropped match unless --new names the evidence that did not exist then, `idea verdict` records a new one.
export const VERDICT_FILE = 'agent-team/idea-verdicts.jsonl';
export const VERDICTS = ['failed', 'dropped', 'parked', 'passed'];
const norm = (t) => ` ${String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
export function readVerdicts(file = join(ROOT, VERDICT_FILE)) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
}
/**
 * Pure: the earlier judgements an idea's text runs into. A verdict-book line matches when every word of one of its key phrases is in the text, in any order (hard);
 * a failed or killed pipeline idea matches when 3 or more of its title's words of 5+ letters are in the text (soft: shown, never refused).
 * -> [{ id, verdict, idea, why, reopen, hard }]
 */
export function ideaSeen({ text = '', verdicts = [], ideas = [] }) {
  const t = norm(text); const out = [];
  for (const v of verdicts) {
    const key = (v.keys ?? []).find((k) => norm(k).trim().split(' ').every((w) => t.includes(` ${w} `))); // every word of the phrase, in any order
    if (key) out.push({ id: v.id, verdict: v.verdict, idea: v.idea, why: v.why, reopen: v.reopen ?? '', hard: true, key });
  }
  for (const it of ideas) {
    if (!['failed', 'killed'].includes(it.status)) continue;
    const words = [...new Set(norm(it.title).split(' ').filter((w) => w.length >= 5))];
    if (words.filter((w) => t.includes(` ${w} `)).length >= 3) out.push({ id: it.id, verdict: it.status, idea: it.title, why: it.why ?? '', reopen: '', hard: false });
  }
  return out;
}
/** Pure: why an idea may not be filed again, or null: a hard match on a failed or dropped verdict with no new evidence named. */
export function ideaSeenRefusal({ seen = [], fresh = '' }) {
  const hit = seen.find((x) => x.hard && ['failed', 'dropped'].includes(x.verdict));
  if (!hit || String(fresh).trim().length >= 20) return null;
  return `${hit.id} already judged this (${hit.verdict}: ${String(hit.why).slice(0, 200)})${hit.reopen ? `; it reopens only on: ${hit.reopen}` : ''}. File it again only with --new "<the evidence that did not exist then>"`;
}
/** Pure: what a new verdict line lacks (empty = may be written). */
export function verdictProblems(f = {}) {
  const v = (k) => (typeof f[k] === 'string' ? f[k].trim() : '');
  const out = ['idea', 'verdict', 'why', 'keys'].filter((k) => !v(k)).map((k) => `--${k} missing`);
  if (v('verdict') && !VERDICTS.includes(v('verdict'))) out.push(`--verdict is one of ${VERDICTS.join(', ')}`);
  if (v('why') && v('why').length < 30) out.push('--why needs the evidence in a sentence (a number, a source, who decided)');
  if (v('keys') && v('keys').split(';').some((k) => k.trim().length < 4)) out.push('--keys are phrases of 4+ letters separated by ";" (the words a later idea would use)');
  return out;
}
export function verdictAdd(f, file = join(ROOT, VERDICT_FILE)) {
  const bad = verdictProblems(f);
  if (bad.length) throw new Error(`refused: ${bad.join('; ')}`);
  const day = new Date().toISOString().slice(0, 10);
  const n = readVerdicts(file).filter((x) => String(x.id).startsWith(`V-${day.replace(/-/g, '')}-`)).length + 1;
  const row = { id: `V-${day.replace(/-/g, '')}-${n}`, at: day, idea: f.idea.trim().slice(0, 200), verdict: f.verdict.trim(), why: f.why.trim().slice(0, 500), keys: f.keys.split(';').map((k) => k.trim().toLowerCase()).filter(Boolean), ...(typeof f.reopen === 'string' && { reopen: f.reopen.trim().slice(0, 200) }), ...(typeof f.src === 'string' && { src: f.src.trim().slice(0, 300) }) };
  appendFileSync(file, `${JSON.stringify(row)}\n`);
  return row.id;
}

/** Appends a vet|kill|keep record. A vet goes through ideaVetRefusal; kill/keep need a why. */
export function ideaRecord(op, id, { verdict, why, human = false } = {}) {
  const it = readIdeas(assignments()).find((x) => x.id === id);
  if (!it) throw new Error(`no idea ${id}`);
  if (!why || why === true) throw new Error(`idea ${op} ${id} needs --why "<evidence>"`);
  if (op === 'vet') {
    if (!['pass', 'fail'].includes(verdict)) throw new Error(`idea vet ${id} pass|fail --why "<evidence>"`);
    const vetter = process.env.ARCHESTACK_JOB || 'manual';
    const no = ideaVetRefusal({ idea: it, vetter, human });
    if (no) throw new Error(`refused: ${no}`);
    appendJsonl(IDEAS, { op, id, verdict, why: String(why).slice(0, 400), vetter });
  } else appendJsonl(IDEAS, { op, id, why: String(why).slice(0, 400) });
}

// ---- may a shift start for a slot alone? ----
/**
 * Pure: a job whose every reason is `slot …` starts a session only with something to do. An event job (redo, inbox, the owner's answer,
 * a failing probe, an assignment) always starts, as before.
 */
export function slotDecision({ reason = '', assignments: open = 0, duty = '', high = [], redo = 0, inbox = 0, answers = 0, dry = '', held = new Set() }) {
  // an event reason whose every id is held (a redo another session claimed, R-20261129-12) is no event: weigh it like a slot
  const isHeld = (r) => { const ids = workIds(r); return ids.length > 0 && ids.every((id) => held.has(id)); };
  const reasons = String(reason).split(' + ').map((r) => r.trim()).filter(Boolean);
  if (!reasons.length || !reasons.every((r) => r.startsWith('slot ') || isHeld(r))) return { go: true, why: 'an event job' };
  const why = open ? `${open} open assignment(s)` : /^DUE /.test(duty) ? duty.split('\n')[0] : !dry && high.some((r) => r.kind === 'HIGH') ? `high row ${high.find((r) => r.kind === 'HIGH').id}` : redo ? `${redo} open redo item(s)` : inbox ? `${inbox} open inbox line(s)` : answers ? 'an answer of the owner\'s' : '';
  return why ? { go: true, why } : { go: false, why: `nothing actionable (lead owns the queue)${dry ? `: ${dry} looked at the high rows and moved none` : ''}` };
}
/**
 * Pure (the owner 2026-11-29: "no 'fewer' empty runs, none by construction"): may an event job start? Only for work it names. A `slot …` reason
 * names none; a reason whose every id is held (another session has it, or its last shift run moved nothing) names none. Nothing else is
 * weighed: no count of other open work, no fallback to GO. -> { go, why }.
 */
export function boundDecision({ reason = '', held = new Set() }) {
  const left = String(reason).split(' + ').map((r) => r.trim()).filter((r) => r && !r.startsWith('slot ')).filter((r) => { const ids = workIds(r); return !(ids.length && ids.every((id) => held.has(id))); });
  return left.length ? { go: true, why: `bound: ${left.join(' + ').slice(0, 140)}` } : { go: false, why: 'nothing bound: every reason is a clock slot or held by another session' };
}
/**
 * Pure: the work a shift is started for, each one named (a clock slot is never work). `due` is agent-team-due.mjs's read-only line,
 * `high` agent-team-high.mjs highRows, `tasks` TASKS.md. A held, waiting or already queued id is not offered. Each item carries a key
 * (the duty, its day and its last run; the row id and a hash of its TASKS.md line): the coordinator offers a key once, so an item comes back only when
 * its row changes or its duty falls due again; an unchanged row whose run moved nothing is never offered twice. -> [{ key, id, reason, text, priority }].
 */
export function workItems({ due = '', high = [], tasks = '', held = new Set(), waiting = [], busy = new Set(), day = '' }) {
  const out = [];
  // every DUE line is offered, keyed by its day and its last run (2026-12-03: with only the first line read and a key per day, a duty due
  // again the same day, like drain every 4 h, was never handed out again and hid every duty after it: revenue ran once a day, not every 6 h)
  for (const d of String(due).matchAll(/^DUE[ \t]+(\S+)(?:[ \t]+(\S+))?[ \t]*$/gm)) {
    if (!busy.has(d[1])) out.push({ key: `duty:${d[1]}:${day}${d[2] ? `:${d[2]}` : ''}`, id: d[1], reason: `duty ${d[1]}`, text: d[1], priority: 1 });
  }
  const lines = String(tasks).split('\n');
  for (const r of high) {
    if (r.kind !== 'HIGH' || held.has(r.id) || waiting.includes(r.id) || busy.has(r.id)) continue;
    const line = lines.find((l) => l.includes(`**${r.id}`)) ?? `${r.id} ${r.title ?? ''}`;
    out.push({ key: `row:${r.id}:${createHash('sha256').update(line).digest('hex').slice(0, 10)}`, id: r.id, reason: `row ${r.id}`, text: `${r.title ?? ''} ${line}`, priority: 2 });
  }
  return out;
}
/**
 * Pure: the T-/F-/R- ids a slot-only shift cannot move now, so they are no reason to start one (2026-11-29: T-397 opened 9 no-op
 * slots while its next step was A-20261128-7, queued for Studio; a redo claimed by shift 1 opened a slot for shift 2): an id named by an
 * open assignment of another routine or by any taken one, a claimed key, or an id the newest shift run naming it inside idleH called a no-op.
 */
export function heldIds({ items = [], claims = [], runs = [], nowMs = Date.now() }) {
  const held = new Set(claims.map((c) => c.key));
  for (const x of items) if ((x.status === 'open' && x.to !== 'shift') || x.status === 'taken') for (const id of workIds(`${x.item} ${x.brief}`)) held.add(id);
  const since = new Date(nowMs - LIMITS.idleH * H).toISOString(); const last = new Map();
  for (const r of runs) {
    if (!(r.at > since)) continue;
    const o = outcome(r).outcome;
    for (const id of workIds(`${r.item ?? ''} ${r.did ?? ''}`)) if (o === 'moved' || isShift(r)) last.set(id, o);
  }
  for (const [id, o] of last) if (o === 'noop') held.add(id);
  return held;
}
/** Live claims from the gate's lock folder (agent-team-gate.sh claim: a folder claim-<KEY>, stale after 6 h) -> [{ key }]. */
export function liveClaims(dir = LOCKS, nowMs = Date.now()) {
  try { return readdirSync(dir).filter((n) => n.startsWith('claim-') && nowMs - statSync(join(dir, n)).mtimeMs < 360 * 6e4).map((n) => ({ key: n.slice(6) })); } catch { return []; }
}
/**
 * Pure: the gate's misses. A shift precheck that said GO for a slot-only job (prechecks.jsonl: reason, why) whose shift run then moved
 * nothing -> [{ at, why, kind, run_id }]. `kind` groups the reasons (`high-row`, `redo`, `assignment`, `duty`, `inbox`, `answer`).
 */
export function gateLeaks({ prechecks = [], runs = [], nowMs = Date.now() }) {
  const since = new Date(nowMs - LIMITS.windowH * H).toISOString(); const out = [];
  const shifts = runs.filter((r) => isShift(r) && !/^owner\b/i.test(r.who ?? ''));
  for (const d of prechecks) {
    if (d.routine !== 'shift' || d.decision !== 'GO' || !(d.at > since) || !d.why || !/^slot /.test(d.reason ?? '') || !String(d.reason).split(' + ').every((x) => x.trim().startsWith('slot '))) continue;
    const r = shifts.find((x) => x.at > d.at && Date.parse(x.at) - Date.parse(d.at) < 3 * H);
    if (!r || outcome(r).outcome !== 'noop') continue;
    const kind = /^high row/.test(d.why) ? 'high-row' : /redo/.test(d.why) ? 'redo' : /assignment/.test(d.why) ? 'assignment' : /^DUE/.test(d.why) ? 'duty' : /inbox/.test(d.why) ? 'inbox' : /answer/.test(d.why) ? 'answer' : 'other';
    out.push({ at: d.at, why: d.why, kind, run_id: r.run_id });
  }
  return out;
}
/**
 * Pure: escalated redo items nobody owns for adoptH become shift assignments, at most adoptMax open at once, one adoption per item
 * (the owner 2026-11-29: 8 escalated items sat on the board for days, the lead saw them and acted on none). -> [{ item, brief, expect }].
 */
export function orphans({ redo = [], items = [], nowMs = Date.now() }) {
  const named = new Set(items.flatMap((x) => workIds(`${x.item} ${x.brief}`)));
  const room = LIMITS.adoptMax - items.filter((x) => ['open', 'taken'].includes(x.status) && /^R-\d{8}-\d+$/.test(x.item)).length;
  if (room <= 0) return [];
  return redoState(redo).filter((it) => it.status === 'escalated' && nowMs - Date.parse(it.at) > LIMITS.adoptH * H && nowMs - Date.parse(it.at) < LIMITS.redoDays * 24 * H && !named.has(it.id))
    .sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(0, room)
    .map((it) => ({ item: it.id, brief: `Escalated redo nobody owns: ${it.found}. Fix it at the cause and \`quality.mjs redo done ${it.id} --evidence <url>\`, or when it is no longer true \`quality.mjs redo close ${it.id}\` and say why in the report. done-when: ${it.id} done or closed.`, expect: `${it.id} done or closed` }));
}
/** Pure: the newest shift run inside idleH when it was a no-op, else ''. High rows it could not move are not a reason to open the next slot (2026-11-28: two shifts 6 min apart re-read the same three rows, one claimed, two waiting). */
export function dryRun(runs = [], nowMs = Date.now()) {
  const last = runs.filter(isShift).at(-1);
  return last && last.at > new Date(nowMs - LIMITS.idleH * H).toISOString() && outcome(last).outcome === 'noop' ? last.run_id : '';
}
/** Pure: a shift job ended, one of its runs since it started moved something and assignments remain -> the next assignment (start a shift at once), else null. */
export function flowNext({ ended = [], runs = [], open = [] }) {
  if (!open.length || !ended.length) return null;
  const from = ended.map((j) => j.started_at).filter(Boolean).sort()[0] ?? '';
  return runs.some((r) => r.at > from && isShift(r) && outcome(r).outcome === 'moved') ? open[0] : null;
}
/** Pure: is the role scan (shift.md 2f) still printed? Not while the lead's queue has work, nor when a shift scanned and found nothing in roleScanH. */
export function roleScan({ assignments: open = 0, runs = [], nowMs = Date.now() }) {
  if (open) return `SKIP ${open} assignment(s) open in the lead's queue: take one (lead.mjs assign take)`;
  const since = new Date(nowMs - LIMITS.roleScanH * H).toISOString();
  const dry = runs.filter((r) => r.at > since && isShift(r) && outcome(r).outcome === 'noop').at(-1);
  return dry ? `SKIP a scan found nothing ${Math.round((nowMs - Date.parse(dry.at)) / 6e4)} min ago (${dry.run_id}); do not repeat it: end the shift, the lead fills the queue` : 'RUN';
}

// ---- reading the state (the only I/O besides the CLI) ----
// Board files are read from origin/main (the shared checkout lags a day behind it; the coordinator fetches every 5 min), else from the checkout.
const seen = new Map();
const text = (rel) => {
  if (seen.has(rel)) return seen.get(rel);
  let t = null;
  if (!process.env.ARCHESTACK_EFF_ROOT && !process.env.QUALITY_OFFLINE && !process.env.GATE_TEST) {
    const r = spawnSync(process.env.ARCHESTACK_GIT ?? 'git-archestack', ['show', `origin/main:${rel}`], { cwd: ROOT, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status === 0) t = r.stdout;
  }
  if (t === null) { try { t = readFileSync(join(REPO(), rel), 'utf8'); } catch { t = ''; } }
  // the board's rows may live in the store (config/tasks.json): the file's text, then the rows (scripts/board-text.mjs)
  if (rel === 'TASKS.md' && t && boardSource(REPO()) === 'db') t = boardText(REPO(), { fileText: t });
  seen.set(rel, t);
  return t;
};
async function high() {
  const tasks = text('TASKS.md'); const roadmap = text('roadmap.yaml');
  if (!tasks || !roadmap) return [];
  try { return (await import('../agent-team-high.mjs')).highRows({ tasks, roadmap }); } catch { return []; }
}
/** Open green pull requests of hq and Studio (two capped GitHub reads; [] offline or on any miss). */
export function greenPrs(call = gh) {
  const out = [];
  for (const repo of ['hq', 'studio']) {
    let rows = [];
    try { rows = JSON.parse(call(['pr', 'list', '-R', `archestack/${repo}`, '--state', 'open', '--limit', '40', '--json', 'number,title,createdAt,isDraft,statusCheckRollup'], 30_000) ?? '[]'); } catch { /* unreadable */ }
    for (const x of rows) {
      const checks = x.statusCheckRollup ?? [];
      const green = checks.length > 0 && checks.every((c) => ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(c.conclusion ?? c.state ?? ''));
      out.push({ repo, number: x.number, title: x.title, createdAt: x.createdAt, draft: Boolean(x.isDraft), green });
    }
  }
  return out;
}
/** Pure: ids of TASKS.md rows of any priority that declare `· wait on:` or `· wait until` (a low-epic row like T-364 is not a high row, yet no-op runs still cite it). */
export const waitingIds = (md = '') => [...md.matchAll(/^- \[[ ~]\] \*\*(T-\d+)\b[^\n]*?· wait (?:on:|until )/gm)].map((m) => m[1]);
/** Pure: a session's reports under one run_id with no #n (no slot lock: the lead, side sessions) each carry its running total;
 * keep each report's own share, so costOver and outcomeTable do not count a session twice (2026-11-29: lead@0936 showed 1387k for ~700k). */
export function ownShare(runs) {
  const last = new Map();
  return runs.map((r) => {
    const p = r.run_id ? last.get(r.run_id) : null; if (r.run_id && r.tokens) last.set(r.run_id, r);
    if (!p?.tokens || !r.tokens) return r;
    const d = {}; for (const k of Object.keys(r.tokens)) d[k] = (r.tokens[k] ?? 0) - (p.tokens[k] ?? 0);
    return Object.values(d).some((v) => v < 0) ? r : { ...r, tokens: d, calls: Math.max(0, (r.calls ?? 0) - (p.calls ?? 0)) };
  });
}
/** Everything signals() reads. `prs` comes from the caller (the coordinator caches the GitHub read; the CLI reads it once). */
export async function gather({ prs = null, nowMs = Date.now() } = {}) {
  let done = []; let active;
  try { const q = await import('./queue.mjs'); done = q.jobs('done'); active = [...q.jobs('queued'), ...q.jobs('running')]; } catch { /* no hq.db yet */ }
  return { runs: ownShare(readJsonl('runs.jsonl')), redo: readJsonl('redo.jsonl'), prechecks: readJsonl('prechecks.jsonl'), jobs: done, active, money: readJsonFile(join(STATE, 'money.json')), prs: prs ?? [], human: text('HUMAN-TASKS.md'), high: await high(), waiting: waitingIds(text('TASKS.md')), assignments: assignments(nowMs), ideas: readJsonl(IDEAS) };
}
/** The coordinator's work read (no model): workItems over the live duty, high rows, holds and TASKS.md. `busy` = words of queued/running job reasons. */
export async function workOffer({ busy = new Set(), nowMs = Date.now() } = {}) {
  const held = heldIds({ items: assignments(nowMs), claims: liveClaims(), runs: readJsonl('runs.jsonl'), nowMs });
  // fail closed and loud: a reader that fails throws (the coordinator logs the step), it never reads as "no work"
  let due = '';
  if (!process.env.GATE_TEST) { const d = spawnSync(process.execPath, [join(REPO(), 'scripts/agent-team-due.mjs'), 'all'], { encoding: 'utf8', timeout: 20_000 }); if (d.status !== 0) throw new Error(`agent-team-due failed: ${(d.stderr || d.error?.message || d.status).toString().slice(0, 120)}`); due = d.stdout ?? ''; }
  const tasks = text('TASKS.md'); const roadmap = text('roadmap.yaml');
  const rows = tasks && roadmap ? (await import('../agent-team-high.mjs')).highRows({ tasks, roadmap }) : [];
  return workItems({ due, high: rows, tasks, held, waiting: waitingIds(tasks), busy, day: new Date(nowMs).toISOString().slice(0, 10) });
}
async function actionable(reason) {
  const items = assignments(); const runs = readJsonl('runs.jsonl');
  const held = heldIds({ items, claims: liveClaims(), runs });
  // an event job starts for the work it names, nothing else (boundDecision); the counting below is only for a slot-only job (the launchd rollback)
  if (String(reason).split(' + ').some((r) => !r.trim().startsWith('slot '))) return boundDecision({ reason, held });
  const st = { reason, held, assignments: openAssignments(items, 'shift').length, redo: redoState(readJsonl('redo.jsonl')).filter((x) => x.status === 'open' && x.to === 'shift' && !held.has(x.id)).length };
  let d = slotDecision(st);
  if (d.go) return d;
  const inbox = text('agent-team/inbox.md').split('\n').filter((l) => /^- \[ \]/.test(l)).length;
  let answers = 0; let on = false;
  for (const l of text('HUMAN-TASKS.md').split('\n')) { if (/^## /.test(l)) on = /^## Chờ duyệt/.test(l); else if (on && (/^- \[x\]/i.test(l) || /bỏ\s*$/.test(l))) answers++; }
  st.dry = dryRun(runs);
  d = slotDecision({ ...st, inbox, answers, high: (await high()).filter((r) => !held.has(r.id)) });
  if (d.go || process.env.GATE_TEST) return d;
  const due = spawnSync(process.execPath, [join(REPO(), 'scripts/agent-team-due.mjs')], { encoding: 'utf8', timeout: 20_000 });
  return due.status === 0 ? slotDecision({ ...st, duty: due.stdout.trim() }) : { go: false, why: 'the duty check failed: no session (fail closed)' };
}

/** The brief the lead session opens with: numbers and pointers, never file contents. */
export function briefText({ table, week, sigs, highRows = [], open = [], paths = {}, runs = [], items = [] }, nowMs = Date.now()) {
  const rows = (kind) => highRows.filter((r) => r.kind === kind);
  const list = (xs, f, max = 8) => (xs.length ? [...xs.slice(0, max).map(f), ...(xs.length > max ? [`- … ${xs.length - max} more`] : [])] : ['- none']);
  const out = [
    `# Lead brief · ${new Date(nowMs).toISOString().slice(0, 16)}Z`, '',
    'Money: run `pnpm kpi --dry-run` and `pnpm money list --days 30` (income, bookings, visits); the target is bookings and income (E11), not pages shipped.', '',
    '## Outcome', outcomeLine(table), outcomeLine(week), '',
    ...reviewText(runs, sigs, nowMs, items), '',
    `## Stuck signals (${sigs.length})`, ...list(sigs, (s) => `- ${s.kind} ${s.key} · since ${String(s.since).slice(5, 16)} · ${String(s.evidence).slice(0, 140)}`, 7), '',
    `## Assignments open (${open.length})`, ...list(open, (a) => `- ${a.id} → ${a.to} p${a.priority} · ${a.item} · ${a.brief.slice(0, 120)}${a.retaken ? ' · taken once, never closed' : ''}`), '',
    '## High rows', `Actionable (${rows('HIGH').length})`, ...list(rows('HIGH'), (r) => `- ${r.id} [${r.state}] ${r.title} (${r.epic})`),
    `Blocked (${rows('BLOCKED').length})`, ...list(rows('BLOCKED'), (r) => `- ${r.id} on ${r.on}`, 10),
    `Date-gated (${rows('WAIT').length}): ${rows('WAIT').map((r) => `${r.id} ${r.until}`).join(', ') || 'none'}`, '',
    '## Read through child agents (paths, not contents)', ...Object.entries(paths).map(([n, v]) => `- ${n}: ${v}`),
  ].join('\n');
  return out.length > 6000 ? `${out.slice(0, 5900)}\n… cut at 6 KB: \`node scripts/quality/lead.mjs signals\` for the rest` : out;
}
const PATHS = () => ({
  'run reports': `${p('runs.jsonl')} (one JSON line a run: who, item, did, links, tokens; \`bash scripts/agent-team-gate.sh log 30\` for the short form)`,
  'transcripts of the sessions': `~/.claude/projects/-Users-you-dev-archestack-hq/<sessionId>.jsonl (session ids: ${join(TICK_DIR(), '<routine>.json')})`,
  'tick logs': `${TICK_DIR()}/coordinator.log, <routine>.log, runs/*.log`,
  'the board': '`pnpm hq status` (the same as https://ops.archestack.com, code src/ops/), `pnpm hq flow`',
  'redo queue': '`node scripts/quality/quality.mjs redo list --all --max 20`',
  'work and plan': 'TASKS.md (grep the row id), roadmap.yaml, HUMAN-TASKS.md, EXPECTATIONS.md E8 E11-E14, agent-team/revenue-ideas.md (grep `^## `)',
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, sub, ...rest] = process.argv.slice(2);
  const a = args(['assign', 'idea'].includes(cmd) ? rest : [sub, ...rest].filter((x) => x !== undefined));
  const fmt = (x) => `${x.id} [${x.status}] → ${x.to} p${x.priority} · ${x.item} · ${x.brief}${x.slot ? ` · slot ${x.slot}` : ''}${x.evidence ? ` · ${x.evidence}` : ''}`;
  try {
    if (cmd === 'signals' || cmd === 'brief') {
      const st = await gather({ prs: greenPrs() });
      const sigs = signals(st);
      if (cmd === 'signals') console.log(a.json ? JSON.stringify(sigs) : sigs.map((s) => `${s.kind} ${s.key} · ${s.evidence}`).join('\n') || 'no signal');
      else {
        const md = briefText({ table: outcomeTable(st.runs), week: outcomeTable(st.runs, Date.now(), 168), sigs, highRows: st.high, open: openAssignments(st.assignments), paths: PATHS(), runs: st.runs, items: st.assignments });
        mkdirSync(join(STATE, 'lead'), { recursive: true }); writeFileSync(p('lead/brief.md'), `${md}\n`);
        console.log(md);
      }
    } else if (cmd === 'actionable') { const d = await actionable(String(a.reason ?? 'slot')); console.log(d.go ? `GO ${d.why}` : `IDLE ${d.why}`); }
    else if (cmd === 'rolescan') console.log(roleScan({ assignments: openAssignments(assignments(), 'shift').length, runs: readJsonl('runs.jsonl') }));
    // refuse, not warn: an assignment without a number cannot be judged later (2026-11-29: A-20261129-7 went in with only the warning)
    else if (cmd === 'assign' && sub === 'add' && typeof a.expect !== 'string') { console.error('lead: refused: add --expect "<number that moves>" [--check YYYY-MM-DD]; without it nobody can judge the assignment later'); process.exitCode = 1; }
    else if (cmd === 'assign' && sub === 'add') { console.log(`ASSIGNED ${assignAdd({ to: a.to, item: a.item, brief: a.brief, priority: a.priority, expect: a.expect, check: a.check, force: Boolean(a.force) })}`); }
    else if (cmd === 'assign' && sub === 'list') console.log(assignments().filter((x) => a.all || ['open', 'taken'].includes(x.status)).filter((x) => !a.to || x.to === a.to).map(fmt).join('\n') || 'no assignment');
    else if (cmd === 'assign' && sub === 'take' && typeof a.job === 'string') { const xs = assignTakeIds({ slot: a.slot, job: a.job }); console.log(xs.length ? xs.map((x) => `ASSIGNMENT ${x.id} · ${x.item} · ${x.brief}\n(yours: do it to its done-when, then \`node scripts/quality/lead.mjs assign done ${x.id} --evidence <url>\`; cannot move → \`assign drop ${x.id} --why "<what blocks it>"\`)`).join('\n') : 'ASSIGNMENT none (this job names no assignment)'); }
    else if (cmd === 'assign' && sub === 'take') { const x = assignTake({ slot: a.slot, to: a.to ?? 'shift' }); console.log(x ? `ASSIGNMENT ${x.id} · ${x.item} · ${x.brief}\n(yours: do it to its done-when, then \`node scripts/quality/lead.mjs assign done ${x.id} --evidence <url>\`; cannot move → \`assign drop ${x.id} --why "<what blocks it>"\`)` : 'ASSIGNMENT none'); }
    else if (cmd === 'assign' && sub === 'done') { if (!a.evidence || a.evidence === true) throw new Error('assign done <id> --evidence <url>'); assignClose('done', a._[0], { evidence: String(a.evidence) }); console.log(`DONE ${a._[0]}`); }
    else if (cmd === 'assign' && sub === 'verdict') { if (!['worked', 'failed'].includes(a._[1]) || !a.why || a.why === true) throw new Error('assign verdict <id> worked|failed --why "<the number, where read>"'); assignClose('verdict', a._[0], { verdict: a._[1], why: String(a.why).slice(0, 300) }); console.log(`VERDICT ${a._[0]} ${a._[1]}`); }
    else if (cmd === 'assign' && sub === 'drop') { assignClose('drop', a._[0], { why: String(a.why ?? '') }); console.log(`DROPPED ${a._[0]}`); }
    else if (cmd === 'idea' && sub === 'add') {
      const bad = ideaProblems(a);
      const no = bad.length ? null : ideaSeenRefusal({ seen: ideaSeen({ text: `${a.title} ${a.test}`, verdicts: readVerdicts(), ideas: readIdeas(assignments()) }), fresh: typeof a.new === 'string' ? a.new : '' });
      if (bad.length || no) { console.error(`lead: refused: ${no ?? bad.join('; ')}`); process.exitCode = 1; } else console.log(`IDEA ${ideaAdd(a)}`);
    } else if (cmd === 'idea' && sub === 'seen') {
      const seen = ideaSeen({ text: a._.join(' '), verdicts: readVerdicts(), ideas: readIdeas(assignments()) });
      console.log(seen.map((x) => `${x.hard ? 'SEEN' : 'NEAR'} ${x.id} [${x.verdict}] ${x.idea} · ${x.why}${x.reopen ? ` · reopens on: ${x.reopen}` : ''}`).join('\n') || 'NEW: no earlier verdict matches these words (try the base project and the mechanic as separate words too)');
    } else if (cmd === 'idea' && sub === 'verdict') console.log(`VERDICT ${verdictAdd(a)} written to ${VERDICT_FILE}: commit it in this PR`);
    else if (cmd === 'idea' && sub === 'verdicts') console.log(readVerdicts().map((x) => `${x.id} [${x.verdict}] ${x.idea} · ${x.why}`).join('\n') || 'no verdict'); else if (cmd === 'idea' && sub === 'list') console.log(readIdeas(assignments()).filter((x) => a.all || !['failed', 'killed', 'kept'].includes(x.status)).map((x) => `${x.id} [${x.status}] ${x.title} · buyer ${x.buyer} · kill ${x.kill} · by ${x.author}${x.assignment ? ` · ${x.assignment}` : ''}${x.why ? ` · ${x.why}` : ''}`).join('\n') || 'no idea');
    else if (cmd === 'idea' && sub === 'vet') { ideaRecord('vet', a._[0], { verdict: a._[1], why: a.why, human: Boolean(a.human) }); console.log(`VETTED ${a._[0]} ${a._[1]}`); }
    else if (cmd === 'idea' && ['kill', 'keep'].includes(sub)) { ideaRecord(sub, a._[0], { why: a.why }); console.log(`${sub.toUpperCase()} ${a._[0]}`); }
    else throw new Error('usage: lead.mjs signals [--json] | brief | actionable [--reason R] | rolescan | assign add|list|take|done|drop|verdict | idea seen|add|list|vet|kill|keep|verdict|verdicts (see the header)');
  } catch (e) { console.error(`lead: ${e.message}`); process.exit(2); }
}
