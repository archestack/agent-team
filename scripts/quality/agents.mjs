// The agent registry (the owner 2026-11-27): which agents exist, which stage of the work each one covers, and who checks whom.
// The coordinator (coordinator.mjs) reads it to hand finished work to an independent reviewer with no decision from the owner.
// THE RULE (the owner: "never play and referee at once"): an agent never grades its own work. Every builder has a reviewer that is a
// different agent; a session started for QA grades and writes no code and merges nothing (agent-team/supervisor.md); the reviewer
// is checked from outside the agents (the selftest, the Monday retro's numbers, the owner through the owner-review label).
// Tier B (config/protected.json): this is part of the ruler. No imports, so the closure rule holds; flow() takes the board's
// snapshot as an argument.

export const RULE = 'No agent grades its own work: a finished run goes to a different agent for QA, and a QA session never builds.';

// The stages work moves through, in order. The coordinator decides the next stage from the board, never a model.
export const STAGES = [
  { id: 'intake', label: 'Intake', what: 'origin/main (inbox, the owner’s answers), GitHub, the runners, the health probe, the redo queue and the run log are read with no model; fixed rules turn them into jobs' },
  { id: 'find', label: 'Find work', what: 'the weekly scout researches fixes for measured pain; a shift with a dry board works the role of its hour' },
  { id: 'build', label: 'Build', what: 'shifts take 5 real items a session, money first: branch, PR, CI, merge, deploy, checked live' },
  { id: 'release', label: 'Studio release', what: 'the RC-tested Studio sha goes to prod with its revert path first, smoke and error tail after' },
  { id: 'qa', label: 'Independent QA', what: 'every finished run is machine-graded and a sample is judged by another agent; a miss goes back through the redo queue' },
  { id: 'evolve', label: 'Review & evolve', what: 'every 12 h the numbers the agents do not write decide which bets stay; lessons seen twice become machine gates' },
];

// kind: coordinator (no model) | builder (does work that is graded) | reviewer (grades, never builds) | machine (a no-model check).
export const AGENTS = [
  { id: 'coordinator', stage: 'intake', kind: 'coordinator', role: 'coordinator', model: 'none', reviewedBy: 'selftest', does: 'one always-on loop: reads every channel, plans, orders by priority, batches, starts sessions, hands finished runs to QA' },
  { id: 'archestack-scout', stage: 'find', kind: 'builder', role: 'scout', model: 'sonnet', reviewedBy: 'archestack-supervisor', does: 'weekly, only with measured pain: reads current docs, reports what fits; read-only' },
  { id: 'archestack-autopilot-20m', stage: 'build', kind: 'builder', role: 'the shift: growth, dev, qa, ux, ops, data, po, ceo, cfo', model: 'sonnet', reviewedBy: 'archestack-supervisor', does: 'redo items first, duties, the owner’s inbox, the board, related repos, then the role of its hour' },
  { id: 'archestack-studio', stage: 'release', kind: 'builder', role: 'Studio release manager', model: 'opus', reviewedBy: 'archestack-supervisor', does: 'Studio prod release, prod health and cost, one harness feature' },
  { id: 'graders', stage: 'qa', kind: 'machine', role: 'machine checks', model: 'none', reviewedBy: 'selftest', does: 'autograde of every run, post-deploy watches (+1 h, +24 h), the live smoke sweep' },
  { id: 'archestack-supervisor', stage: 'qa', kind: 'reviewer', role: 'QA / supervisor', model: 'sonnet', reviewedBy: 'owner', does: 'judges a sample of the handed runs against the role bar and EXPECTATIONS.md; misses to the redo queue; writes no code, never merges' },
  { id: 'archestack-lead', stage: 'evolve', kind: 'builder', role: 'the lead: owns the outcome (bookings, income)', model: 'opus', reviewedBy: 'archestack-supervisor', does: 'starts only on changed stuck signals: reads runs and the board through child agents, removes the blocker, writes concrete assignments, refactors what wastes tokens' },
  { id: 'evolve-cycle', stage: 'evolve', kind: 'machine', role: '12 h review', model: 'none', reviewedBy: 'selftest', does: 'effectiveness numbers, kept or reverted bets, the owner’s digest; runs inside the supervisor’s gate' },
];
const byId = (agents) => Object.fromEntries(agents.map((a) => [a.id, a]));
const OUTSIDE = new Set(['owner', 'selftest']); // reviewers that are not agents

/** Pure: every way the registry breaks the rule (empty = independent). Also: every routine has an entry, every stage is known. */
export function violations(agents = AGENTS, routineIds = []) {
  const m = byId(agents); const out = [];
  for (const a of agents) {
    if (!STAGES.some((s) => s.id === a.stage)) out.push(`${a.id}: unknown stage ${a.stage}`);
    if (!a.reviewedBy) out.push(`${a.id}: nobody reviews it`);
    else if (a.reviewedBy === a.id) out.push(`${a.id} reviews itself`);
    else if (!OUTSIDE.has(a.reviewedBy)) {
      const r = m[a.reviewedBy];
      if (!r) out.push(`${a.id}: reviewer ${a.reviewedBy} is not an agent`);
      else if (r.kind !== 'reviewer') out.push(`${a.id}: reviewer ${r.id} is a ${r.kind}, only a reviewer may grade`);
      else if (r.reviewedBy === a.id) out.push(`${a.id} and ${r.id} review each other`);
    }
    if (a.kind !== 'builder' && !OUTSIDE.has(a.reviewedBy)) out.push(`${a.id}: a ${a.kind} is checked from outside the agents (owner / selftest)`);
  }
  for (const id of routineIds) if (!m[id]) out.push(`${id}: a routine with no registry entry (no stage, no reviewer)`);
  return out;
}
export function assertIndependent(agents = AGENTS, routineIds = []) {
  const v = violations(agents, routineIds);
  if (v.length) throw new Error(`agent registry breaks the independence rule: ${v.join('; ')}`);
}

/** The agent that reviews `id`'s runs, or null (a reviewer, a machine, the coordinator, an unknown routine). */
export const reviewerOf = (id, agents = AGENTS) => { const a = byId(agents)[id]; return a?.kind === 'builder' && !OUTSIDE.has(a.reviewedBy) ? a.reviewedBy : null; };

/**
 * Pure: new run rows ({ agent, run_id, result }) -> the QA jobs they are owed: [{ routine: <reviewer>, reason: 'qa <run id>' }].
 * Only a builder's run that did something is handed over ('no-change' is not work to grade), never to its own routine, and the
 * items of one session (<run>, <run>#2, ...) are one hand-over.
 */
export function qaHandoff(rows = [], agents = AGENTS) {
  const out = []; const seen = new Set();
  for (const r of rows) {
    const reviewer = reviewerOf(r.agent, agents);
    if (!reviewer || reviewer === r.agent || !r.run_id || r.result === 'no-change') continue;
    const reason = `qa ${String(r.run_id).split('#')[0]}`;
    if (seen.has(reason)) continue;
    seen.add(reason);
    out.push({ routine: reviewer, reason });
  }
  return out;
}
/** What a session started for QA is told, on top of its own procedure. */
export const QA_ONLY = 'This session was started by the coordinator to grade the runs named in JOB (handed over when their builders finished). Grade only: you did not build this work and you fix none of it; a miss goes to the redo queue for its builder.';

/** Pure: the live flow for `hq flow` and the board site, from the board's snapshot (board.mjs snapshot()). */
export function flow(s, agents = AGENTS) {
  const last = Object.fromEntries((s.runs ?? []).map((r) => [r.agent, r]));
  const running = (id) => (s.running ?? []).filter((j) => j.routine === id);
  const queued = (id) => (s.queued ?? []).find((j) => j.routine === id) ?? null;
  const awaitingQa = (s.queued ?? []).concat(s.running ?? []).flatMap((j) => String(j.reason).split(' + ').filter((r) => r.startsWith('qa '))).length;
  return {
    at: s.at, beat: s.beat ?? null, rule: RULE, violations: violations(agents),
    stages: STAGES.map((st) => ({ ...st, agents: agents.filter((a) => a.stage === st.id).map((a) => {
      const run = running(a.id); const q = queued(a.id); const l = last[a.id];
      const state = a.kind === 'coordinator' || a.kind === 'machine' ? 'on' : run.length ? 'running' : q ? 'queued' : 'idle';
      return {
        ...a, state, sessions: run.length,
        job: run[0] ? { id: run[0].id, reason: String(run[0].reason).slice(0, 140), priority: run[0].priority, since: run[0].started_at, waits: null }
          : q ? { id: q.id, reason: String(q.reason).slice(0, 140), priority: q.priority, since: q.created_at, waits: (s.deferred ?? {})[q.id] ?? null } : null,
        last: l ? { at: l.at, who: l.who, item: l.item, result: l.result, day: l.day } : null,
      };
    }) })),
    channels: (s.sources ?? []).map((x) => ({ name: x.name, state: x.state, ageMin: x.ageMin, error: x.last_error })),
    claims: (s.claims ?? []).map((c) => ({ key: c.key, owner: c.owner, what: c.what })),
    slots: s.slots ?? [], awaitingQa, limit: s.limit || null, seat: s.seat ?? null, findings: s.findings ?? [],
  };
}
