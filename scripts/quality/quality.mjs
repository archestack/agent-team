#!/usr/bin/env node
// The agent team's quality loop, one CLI (agent-team/quality.md). No model: every step here is deterministic.
//   precheck supervisor                      STOP | IDLE <why> | JOBS <what>, plus RUN <id> and REDO <ids>
//   run --run-id --routine --who --item --did [--links "u1 u2"] [--tokens "in cached out"] [--calls n]
//                                            one line in runs.jsonl (agent-team-gate.sh report calls it)
//   grade --routine R --run-ids a,b --pass n --miss n [--categories kind:n,..] [--redo-opened n] [--redo-closed n] [--escalated n]
//   redo add --to OWNER --sig SIG --found .. --evidence .. --fix .. [--kind K] [--severe]
//   redo done ID --evidence ..   |  redo close ID  |  redo reopen ID --why ..  |  redo list [--to OWNER] [--all]
//   lesson add --role R --sig SIG --what .. --rule ..  |  lesson gate ID GATE  |  lesson list [--debt]
//   proposal add COMMIT METRIC up|down "hypothesis"  |  proposal check  |  proposal close COMMIT kept|reverted
//   runfile --routine R [--title T] -        a run report (≤ 30 lines) in runs/<routine>/<day>-<hhmm>.md
//   cost [--since ISO] [--until ISO]         median tool calls and tokens of working runs
//   rotate                                   moves lines older than 35 days to archive/<YYYY-MM>/
// Loop limit (the owner 2026-11-12): a redo item at round 3, or a signature seen again after it was closed, is escalated.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { measure } from './effectiveness.mjs';
import { appendJsonl, args, local, median, newRunId, p, readJsonl, ROOT, stopped, WINDOW_DAYS, writeState } from './lib.mjs';
import { proposals } from './protected-lib.mjs';

const [cmd, sub, ...rest] = process.argv.slice(2);
const fail = (m, code = 2) => {
  console.error(`quality: ${m}`);
  process.exit(code);
};

// ---- redo queue (redo.jsonl is an event log; the queue is its fold) ----
export function redoItems() {
  const items = new Map();
  for (const e of readJsonl('redo.jsonl')) {
    if (e.op === 'open') items.set(e.id, { ...e, status: e.status ?? 'open', opened: e.at });
    const it = items.get(e.id);
    if (!it || e.op === 'open') continue;
    if (e.op === 'bump') Object.assign(it, { round: e.round, status: 'open', last: e.why });
    if (e.op === 'done') Object.assign(it, { status: 'done', done_evidence: e.evidence, done_at: e.at });
    if (e.op === 'close') Object.assign(it, { status: 'closed', closed_at: e.at });
    if (e.op === 'escalate') Object.assign(it, { status: 'escalated', last: e.why });
  }
  return [...items.values()];
}

/** The proposal id in a done-evidence ("patch <id>") when that proposal pull request (or old-flow patch) still waits for the owner, else null. */
export const waitingPatch = (evidence) => {
  const id = /\bpatch\s+([A-Za-z0-9._-]+)/.exec(evidence ?? '')?.[1];
  return id && proposals(ROOT).some((x) => x.id === id) ? id : null;
};
function redoAdd(o) {
  for (const k of ['to', 'sig', 'found', 'fix']) if (!o[k]) fail(`redo add needs --${k}`);
  const items = redoItems();
  // An escalated item already waits for an owner: a new item for the same signature only multiplies the signal (2026-11-29: one EXPECT
  // signature opened and escalated a fresh item every day, 15 of the lead's 29 stuck signals).
  const held = items.find((i) => i.sig === o.sig && i.status === 'escalated');
  if (held) return console.log(`STILL ESCALATED ${held.id}: same signature, not opened again`);
  const live = items.find((i) => i.sig === o.sig && ['open', 'done'].includes(i.status));
  if (live) {
    // A Tier B fix is a proposal pull request only the owner can merge. While it waits the finding stays true, so the same signature comes back every run:
    // that is not a failed redo, and bumping it would escalate at round 3 for no reason (review 2026-11-20).
    const patch = live.status === 'done' ? waitingPatch(live.done_evidence) : null;
    if (patch) return console.log(`WAITING ${live.id}: proposal ${patch} waits for the owner (protected.mjs list); not bumped`);
    const round = live.round + 1;
    appendJsonl('redo.jsonl', { op: 'bump', id: live.id, round, why: o.found });
    if (round >= 3) appendJsonl('redo.jsonl', { op: 'escalate', id: live.id, why: `round ${round}` });
    return console.log(`${round >= 3 ? 'ESCALATED' : 'BUMPED'} ${live.id} round ${round}`);
  }
  const { day } = local();
  const n = items.filter((i) => i.id.startsWith(`R-${day.replaceAll('-', '')}-`)).length + 1;
  const id = `R-${day.replaceAll('-', '')}-${n}`;
  const repeat = items.some((i) => i.sig === o.sig && i.status === 'closed');
  appendJsonl('redo.jsonl', {
    op: 'open', id, to: o.to, sig: o.sig, kind: o.kind ?? 'other', severe: !!o.severe, round: 1,
    found: o.found, evidence: o.evidence ?? '', fix: o.fix, run_id: o.runId ?? null,
  });
  if (repeat) appendJsonl('redo.jsonl', { op: 'escalate', id, why: 'same signature again after it was closed' });
  console.log(`${repeat ? 'ESCALATED' : 'OPENED'} ${id}`);
}

const age = (iso) => Math.floor((Date.now() - new Date(iso)) / 864e5);
const redoLine = (i) => `${i.id} · to ${i.to} · ${i.kind}${i.severe ? ' · SEVERE' : ''} · round ${i.round} · ${i.status} · ${age(i.opened)} d · ${i.found} · fix: ${i.fix}`.slice(0, 400);

// ---- lessons ----
export function lessons() {
  const m = new Map();
  for (const e of readJsonl('lessons.jsonl')) {
    if (e.op === 'add') m.set(e.id, { ...e, seen: 1, gate: e.gate ?? 'none' });
    const l = m.get(e.id);
    if (l && e.op === 'seen') l.seen += 1;
    if (l && e.op === 'gate') l.gate = e.gate;
  }
  return [...m.values()];
}

// ---- proposals: self-changes as bets, judged on the numbers after 7 days ----
const runsIn = (from, to) => readJsonl('runs.jsonl').filter((r) => r.at >= from && r.at < to && r.routine === 'shift');
const gradesIn = (from, to) => readJsonl('grades.jsonl').filter((g) => g.at >= from && g.at < to);
const working = (rs) => rs.filter((r) => r.result !== 'no-change');
const total = (r) => (r.tokens ? r.tokens.in + r.tokens.cached : NaN);
// A bet is judged on numbers the graded agents do not write (the owner 2026-11-20): eff_* come from the tick's run records, Claude Code's
// transcripts and TASKS.md (effectiveness.mjs, any past window, no snapshot needed). The older metrics below come from the agents' own
// reports and grades: `proposal add` refuses them unless --self-graded says why.
const live = (key, w) => {
  const m = measure(Date.parse(w.to), (Date.parse(w.to) - Date.parse(w.from)) / 36e5);
  return key === 'noop_share' && !m.judged ? null : m[key]; // no session with a transcript: unknown, not a share of 0
};
const eff = (key) => (_, __, w) => live(key, w);
// A past week cannot be measured again a week later (review 2026-11-20): Claude Code deletes transcripts after cleanupPeriodDays (7 here),
// the tick keeps 500 runs (~9 days), and prompt size, backlog and probe age are read from today's files, so "before" equals "after".
// So a bet is judged from the snapshots the 12 h cycle recorded at the time (effectiveness.jsonl, no model) when both weeks have
// MIN_SNAPSHOTS of them; the live measure is the fallback, and never for the point-in-time numbers. Snapshots of different window
// lengths are made comparable: per-session numbers weighted by their sessions, counts scaled to 12 h, point-in-time numbers averaged.
export const MIN_SNAPSHOTS = 3;
const SNAP_KIND = { tokens_per_session: 'session', minutes_per_session: 'session', noop_share: 'judged', tick_errors: 'count', backlog: 'point', prompt_kb: 'point', probe_age_min: 'point', expect_open: 'point' };
const POINT_IN_TIME = new Set(['backlog', 'prompt_kb', 'probe_age_min']);
export function fromSnapshots(key, w, snaps = readJsonl('effectiveness.jsonl')) {
  const xs = snaps.filter((x) => x.at >= w.from && x.at < w.to && typeof x[key] === 'number' && x.hours > 0);
  if (xs.length < MIN_SNAPSHOTS) return null;
  const kind = SNAP_KIND[key];
  if (kind === 'count') return xs.reduce((t, x) => t + (x[key] * 12) / x.hours, 0) / xs.length;
  if (kind === 'point') return xs.reduce((t, x) => t + x[key], 0) / xs.length;
  const wt = (x) => (kind === 'judged' ? (x.judged ?? x.sessions ?? 0) : (x.sessions ?? 0));
  const total = xs.reduce((t, x) => t + wt(x), 0);
  return total ? xs.reduce((t, x) => t + x[key] * wt(x), 0) / total : null;
}
// A window with a hole in its snapshots (the box was off: 2026-11-30 to 12-02 and 12-04 to 12-09, 3 sessions where 12 h normally holds 30) measures the outage, not the change:
// R-20261209-4 and -5 sent back two harmless bets (9a7cef4 only adds E3 to the cited set) because the after week held such a hole. No verdict then (R-20261209-4).
export const MAX_SNAPSHOT_GAP_H = 30;
export const hasHole = (w, snaps = readJsonl('effectiveness.jsonl')) => {
  const at = snaps.filter((x) => x.at >= w.from && x.at < w.to).map((x) => Date.parse(x.at)).sort((x, y) => x - y);
  return at.some((t, i) => i > 0 && t - at[i - 1] > MAX_SNAPSHOT_GAP_H * 36e5);
};
/** Before and after of an eff_* bet, both from the same source. */
export function effPair(key, wb, wa, snaps = readJsonl('effectiveness.jsonl')) {
  if (hasHole(wb, snaps) || hasHole(wa, snaps)) return [null, null];
  const [sb, sa] = [fromSnapshots(key, wb, snaps), fromSnapshots(key, wa, snaps)];
  if (sb !== null && sa !== null) return [sb, sa];
  return POINT_IN_TIME.has(key) ? [null, null] : [live(key, wb), live(key, wa)];
}
export const METRICS = {
  eff_tokens_per_session: eff('tokens_per_session'),
  eff_minutes_per_session: eff('minutes_per_session'),
  eff_noop_share: eff('noop_share'),
  eff_backlog: eff('backlog'),
  eff_prompt_kb: eff('prompt_kb'),
  eff_tick_errors: eff('tick_errors'),
  eff_probe_age_min: eff('probe_age_min'),
  eff_expect_open: eff('expect_open'),
  pass_rate: (g) => {
    const ps = g.reduce((s, x) => s + x.pass, 0);
    const ms = g.reduce((s, x) => s + x.miss, 0);
    return ps + ms ? ps / (ps + ms) : null;
  },
  misses: (g) => g.reduce((s, x) => s + x.miss, 0),
  escalated: (g) => g.reduce((s, x) => s + (x.escalated ?? 0), 0),
  items_done: (_, r) => working(r).length,
  tokens_per_run: (_, r) => median(working(r).map(total)),
  calls_per_run: (_, r) => median(working(r).map((x) => x.calls)),
};
export const SELF_GRADED = new Set(['pass_rate', 'misses', 'escalated', 'items_done', 'tokens_per_run', 'calls_per_run']);
const DOWN_IS_GOOD = new Set(['misses', 'escalated', 'tokens_per_run', 'calls_per_run', 'eff_tokens_per_session', 'eff_minutes_per_session', 'eff_noop_share', 'eff_backlog', 'eff_prompt_kb', 'eff_tick_errors', 'eff_probe_age_min', 'eff_expect_open']);

/** Every open bet with its verdict: WAIT (under 7 days), TOO-LITTLE-DATA, KEEP or REVERT. The 12 h review acts on these. */
export function proposalDecisions() {
  const all = readJsonl('proposals.jsonl');
  const closed = new Set(all.filter((x) => x.status !== 'open').map((x) => x.commit));
  const out = [];
  for (const pr of all.filter((x) => x.status === 'open' && !closed.has(x.commit))) {
    const t = new Date(pr.since).getTime();
    if (Date.now() - t < 7 * 864e5) {
      out.push({ ...pr, verdict: 'WAIT', line: `WAIT ${pr.commit} ${pr.metric}: under 7 days old` });
      continue;
    }
    const iso = (ms) => new Date(ms).toISOString();
    const wb = { from: iso(t - 7 * 864e5), to: iso(t) };
    const wa = { from: iso(t), to: iso(t + 7 * 864e5) };
    const fn = METRICS[pr.metric];
    if (!fn) {
      out.push({ ...pr, verdict: 'TOO-LITTLE-DATA', line: `TOO-LITTLE-DATA ${pr.commit} ${pr.metric} (unknown metric)` });
      continue;
    }
    const [before, after] = pr.metric.startsWith('eff_') ? effPair(pr.metric.slice(4), wb, wa) : [fn(gradesIn(wb.from, wb.to), runsIn(wb.from, wb.to), wb), fn(gradesIn(wa.from, wa.to), runsIn(wa.from, wa.to), wa)];
    if (before === null || after === null || before === undefined || after === undefined) {
      out.push({ ...pr, verdict: 'TOO-LITTLE-DATA', line: `TOO-LITTLE-DATA ${pr.commit} ${pr.metric} (before ${before}, after ${after}${pr.metric.startsWith('eff_') ? `; needs ${MIN_SNAPSHOTS} recorded 12 h snapshots in each week, none more than ${MAX_SNAPSHOT_GAP_H} h apart` : ''})` });
      continue;
    }
    const better = pr.direction === 'up' ? after >= before : after <= before;
    const f = (x) => (Number.isInteger(x) ? x : x.toFixed(2));
    out.push({ ...pr, verdict: better ? 'KEEP' : 'REVERT', before, after, line: `${better ? 'KEEP' : 'REVERT'} ${pr.commit} ${pr.metric} ${f(before)} -> ${f(after)} · ${pr.hypothesis}` });
  }
  return out;
}
function proposalCheck() {
  for (const d of proposalDecisions()) console.log(d.line);
}

// ---- rotation: live files hold only the last WINDOW_DAYS ----
function rotate() {
  const cut = new Date(Date.now() - WINDOW_DAYS * 864e5).toISOString();
  const closedRedo = new Set(redoItems().filter((i) => i.status === 'closed' && (i.closed_at ?? i.at) < cut).map((i) => i.id));
  const closedProp = new Set(readJsonl('proposals.jsonl').filter((x) => x.status !== 'open' && x.at < cut).map((x) => x.commit));
  const rules = {
    'runs.jsonl': (r) => r.at < cut,
    'grades.jsonl': (r) => r.at < cut,
    'prechecks.jsonl': (r) => r.at < cut,
    'sent.jsonl': (r) => r.at < cut,
    'tasks-added.jsonl': (r) => r.at < cut,
    'watches.jsonl': (r) => r.at < cut,
    'redo.jsonl': (r) => closedRedo.has(r.id),
    'proposals.jsonl': (r) => closedProp.has(r.commit),
  };
  let moved = 0;
  for (const [f, old] of Object.entries(rules)) {
    if (!existsSync(p(f))) continue;
    const keep = [];
    for (const line of readFileSync(p(f), 'utf8').split('\n').filter(Boolean)) {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      if (old(r)) {
        appendJsonl(`archive/${r.at.slice(0, 7)}/${f}`, { ...r, at: r.at });
        moved++;
      } else keep.push(line);
    }
    writeFileSync(p(`${f}.tmp`), keep.length ? keep.join('\n') + '\n' : '');
    renameSync(p(`${f}.tmp`), p(f));
  }
  console.log(`rotate: ${moved} lines archived`);
}

function main() {
const o = args(rest);
const word = (x) => (typeof x === 'string' ? x : '');

if (cmd === 'precheck') {
  const routine = sub;
  if (!routine) fail('precheck <routine>');
  if (stopped()) {
    appendJsonl('prechecks.jsonl', { routine, decision: 'STOP' });
    console.log('STOP the STOP file exists (quality state folder)');
    process.exit(0);
  }
  const runs = readJsonl('runs.jsonl');
  // a run that only recorded a skipped gate (tick.mjs on IDLE, result no-change) graded nothing: the runs since the last real one still wait
  const last = runs.filter((r) => r.routine === routine && r.result !== 'no-change').at(-1)?.at ?? '1970';
  const mine = redoItems().filter((i) => i.to === routine && i.status === 'open');
  let decision;
  let why;
  if (routine === 'supervisor') {
    // Batched (the owner 2026-12-09: fewer sessions). Before, every done redo item ever counted, so 19 items nobody closed made every 4 h slot
    // JOBS (24 sessions a week). Now: its own redo, a redo marked done since the last run, SUP_BATCH runs to grade, the oldest one waiting
    // SUP_HOLD_H, older done items once SUP_HOLD_H passed, or no supervisor run yet. Otherwise the runs gather for one session.
    const SUP_BATCH = 6; const SUP_HOLD_H = 12; const hAgo = (t) => (Date.now() - Date.parse(t)) / 36e5;
    const fresh = runs.filter((r) => r.routine !== 'supervisor' && r.at > last);
    const toGrade = fresh.length;
    const done = redoItems().filter((i) => i.status === 'done');
    const regrade = done.filter((i) => String(i.done_at ?? '') > last).length;
    const due = last === '1970' || mine.length || regrade || toGrade >= SUP_BATCH || (toGrade && hAgo(fresh[0].at) >= SUP_HOLD_H) || ((toGrade || done.length) && hAgo(last) >= SUP_HOLD_H);
    decision = (toGrade || done.length || mine.length) && due ? 'JOBS' : 'IDLE';
    why = decision === 'JOBS' ? `grade:${toGrade} runs,regrade:${regrade || done.length} redo,own redo:${mine.length}`
      : toGrade || done.length ? `gathering a batch: ${toGrade} run(s) to grade, ${done.length} older redo to re-grade (JOBS at ${SUP_BATCH} runs, a new done redo, or ${SUP_HOLD_H} h)`
      : 'no new runs and no redo waiting for a re-grade since the last supervisor run';
  } else fail(`no precheck for ${routine} (shifts use agent-team-gate.sh precheck)`);
  const id = newRunId(routine);
  appendJsonl('prechecks.jsonl', { routine, decision, why, run_id: id, last_run: last });
  console.log(`RUN ${id}`);
  if (mine.length) console.log(`REDO ${mine.map((i) => i.id).join(',')}`);
  console.log(`${decision} ${why}`);
} else if (cmd === 'run') {
  const a = args([sub, ...rest].filter((x) => x !== undefined));
  if (!a.routine || !a.who) fail('run needs --routine and --who');
  const [i, c, out] = word(a.tokens).split(' ').map(Number);
  const did = word(a.did);
  appendJsonl('runs.jsonl', {
    run_id: word(a.runId) || newRunId(a.routine), routine: a.routine, who: a.who, item: word(a.item), did: did.slice(0, 600),
    links: word(a.links).split(/\s+/).filter(Boolean),
    tokens: Number.isFinite(i) ? { in: i, cached: c, out } : null,
    calls: a.calls ? Number(a.calls) : null,
    // a "did:" part means something changed, even when "skipped:" appears elsewhere (2026-11-13: "Studio skipped: …" in found);
    // but "did: skipped, no change: …" is no change (R-20261120-6: graded as done, then missed for naming no PR)
    result: (/\bdid:\s*(skipped|no change|not yet|nothing changed)\b/i.test(did) || (!/\bdid:/i.test(did) && /^\s*(skipped|no change|not yet)|\bskipped:|no-change/i.test(did))) ? 'no-change' : 'done',
  });
  console.log('run recorded');
} else if (cmd === 'grade') {
  const a = args([sub, ...rest].filter((x) => x !== undefined));
  if (!a.routine) fail('grade needs --routine');
  const n = (v) => (v === undefined ? 0 : Number(v));
  appendJsonl('grades.jsonl', {
    routine: a.routine, run_ids: word(a.runIds).split(',').filter(Boolean), pass: n(a.pass), miss: n(a.miss),
    redo_opened: n(a.redoOpened), redo_closed: n(a.redoClosed), escalated: n(a.escalated),
    categories: Object.fromEntries(word(a.categories).split(',').filter(Boolean).map((c) => { const [k, v] = c.split(':'); return [k, Number(v ?? 1)]; })),
  });
  console.log(`graded ${a.routine}: pass ${n(a.pass)} miss ${n(a.miss)}`);
} else if (cmd === 'redo') {
  if (sub === 'add') redoAdd(o);
  else if (sub === 'done' || sub === 'close' || sub === 'reopen') {
    const id = o._[0];
    const it = redoItems().find((i) => i.id === id);
    if (!it) fail(`no redo item ${id}`);
    if (sub === 'done') {
      if (!o.evidence) fail('redo done needs --evidence (PR, URL, run id; for a Tier B file: "patch <id>" from protected.mjs propose)');
      if (/^\s*patch\s/.test(o.evidence) && !waitingPatch(o.evidence)) fail(`no proposal waits under that id (${o.evidence}): run \`protected.mjs propose\` first, \`protected.mjs list\` shows the ids`);
      appendJsonl('redo.jsonl', { op: 'done', id, evidence: o.evidence });
    } else if (sub === 'close') appendJsonl('redo.jsonl', { op: 'close', id });
    else redoAdd({ ...it, found: o.why ?? 'still failing on re-grade' });
    if (sub !== 'reopen') console.log(`${id} ${sub}`);
  } else if (sub === 'list') {
    const xs = redoItems().filter((i) => (o.all ? i.status !== 'closed' : i.status === 'open') && (!o.to || i.to === o.to));
    xs.sort((a, b) => Number(b.severe) - Number(a.severe) || (a.opened < b.opened ? -1 : 1));
    for (const i of xs.slice(0, Number(o.max ?? 5))) console.log(redoLine(i));
    if (xs.length > Number(o.max ?? 5)) console.log(`… ${xs.length - Number(o.max ?? 5)} more`);
    if (!xs.length) console.log('none');
  } else fail('redo add|done|close|reopen|list');
} else if (cmd === 'lesson') {
  if (sub === 'add') {
    for (const k of ['role', 'sig', 'what', 'rule']) if (!o[k]) fail(`lesson add needs --${k}`);
    const l = lessons().find((x) => x.sig === o.sig);
    if (l) {
      appendJsonl('lessons.jsonl', { op: 'seen', id: l.id });
      console.log(`${l.id} seen ${l.seen + 1}${l.seen + 1 >= 2 && l.gate === 'none' ? ' · NEEDS A MACHINE GATE' : ''}`);
    } else {
      const id = `L-${lessons().length + 1}`;
      appendJsonl('lessons.jsonl', { op: 'add', id, role: o.role, sig: o.sig, what: o.what, rule: o.rule, gate: o.gate ?? 'none' });
      console.log(`${id} added`);
    }
  } else if (sub === 'gate') {
    const [id, gate] = o._;
    if (!lessons().some((x) => x.id === id) || !gate) fail('lesson gate <id> <gate path or check name>');
    appendJsonl('lessons.jsonl', { op: 'gate', id, gate });
    console.log(`${id} gated by ${gate}`);
  } else if (sub === 'list') {
    const xs = lessons().filter((l) => !o.debt || (l.seen >= 2 && l.gate === 'none'));
    for (const l of xs) console.log(`${l.id} · ${l.role} · seen ${l.seen} · gate: ${l.gate} · ${l.what} · ${l.rule}`);
    if (!xs.length) console.log('none');
  } else fail('lesson add|gate|list');
} else if (cmd === 'proposal') {
  if (sub === 'add') {
    const [commit, metric, direction, hypothesis] = o._;
    if (!METRICS[metric] || !['up', 'down'].includes(direction) || !hypothesis) fail(`proposal add <commit> <${Object.keys(METRICS).filter((m) => !SELF_GRADED.has(m)).join('|')}> <up|down> "<hypothesis>" [--self-graded "<why no objective metric fits>"]`);
    if (SELF_GRADED.has(metric) && !(typeof o.selfGraded === 'string' && o.selfGraded.length > 10)) fail(`${metric} comes from the agents' own reports and grades; bet on an eff_* metric (objective), or add --self-graded "<why none fits>"`);
    if ((direction === 'down') !== DOWN_IS_GOOD.has(metric)) console.log(`note: ${metric} usually improves ${DOWN_IS_GOOD.has(metric) ? 'down' : 'up'}`);
    appendJsonl('proposals.jsonl', { commit, since: word(o.since) || new Date().toISOString(), metric, direction, hypothesis, status: 'open' });
    console.log(`proposal recorded: ${commit} ${metric} ${direction}`);
  } else if (sub === 'check') proposalCheck();
  else if (sub === 'close') {
    const [commit, status] = o._;
    if (!['kept', 'reverted'].includes(status)) fail('proposal close <commit> kept|reverted');
    appendJsonl('proposals.jsonl', { commit, status });
    console.log(`proposal ${commit} ${status}`);
  } else fail('proposal add|check|close');
} else if (cmd === 'runfile') {
  const a = args([sub, ...rest].filter((x) => x !== undefined));
  if (!a.routine || !a.stdin) fail('runfile --routine R -  (body on stdin)');
  const body = readFileSync(0, 'utf8').trim();
  const lines = body.split('\n').length;
  if (lines > 30) fail(`body is ${lines} lines; a run report is at most 30 lines (details go in the PR body)`);
  const { day, hhmm } = local();
  const rel = `runs/${a.routine}/${day}-${hhmm}.md`;
  writeState(rel, `# ${a.routine} · ${day} ${hhmm}${a.title ? ` · ${a.title}` : ''}\n\n${body}\n`);
  console.log(`wrote ${rel}`);
} else if (cmd === 'cost') {
  const a = args([sub, ...rest].filter((x) => x !== undefined));
  const rs = working(runsIn(word(a.since) || '1970', word(a.until) || '9999'));
  console.log(`runs ${rs.length} · median calls ${median(rs.map((r) => r.calls))} · median tokens ${median(rs.map(total))}`);
} else if (cmd === 'rotate') rotate();
else fail('usage: precheck|run|grade|redo|lesson|proposal|runfile|cost|rotate (see the header)');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
