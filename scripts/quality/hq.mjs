#!/usr/bin/env node
// `pnpm hq <command>`: the whole board in one call (the owner 2026-11-27). Reads hq.db, which the coordinator writes every 30 s.
//   status          running sessions, queued jobs and why each waits, claims, channels, what needs attention, the last runs
//   digest          the few lines every session reads when it opens (the gate prints them)
//   flow [--json]   the agents by stage: who builds, who reviews whom, what each is doing now (the board site draws the same)
//   claims          live claims and running slots
//   claim KEY [NOTE] / release KEY   the gate's own claim and unclaim (agent-team-gate.sh), then the mirror is refreshed
//   sessions [N] [--status S] [--task KEY]   the latest sessions (queued, running, ended) with status and task ids (sessions.mjs)
//   session ID      one session: why it was owed, its status, task ids and the condensed conversation
//   sessions --json     the latest 60 as the web board gets them (ops board snapshot)
//   sessions backfill   fill the history from the jobs table (every job that ran kept its session id)
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, readJsonl } from './lib.mjs';
import { digest, mirrorClaims, snapshot } from './board.mjs';
import { flow } from './agents.mjs';
import { cursor } from './hqdb.mjs';
import { assignments, outcomeLine, outcomeTable } from './lead.mjs';
import * as sessions from './sessions.mjs';

const [cmd = 'status', ...a] = process.argv.slice(2);
const local = (isoOrMs) => (isoOrMs ? new Date(isoOrMs).toLocaleString('sv-SE').slice(5, 16) : '');
const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60e3); return m < 1 ? 'under a minute ago' : m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

if (cmd === 'claim' || cmd === 'release') {
  if (!a[0]) { console.error(`usage: hq ${cmd} KEY${cmd === 'claim' ? ' [NOTE]' : ''}`); process.exit(2); }
  const r = spawnSync('bash', [join(ROOT, 'scripts/agent-team-gate.sh'), cmd === 'claim' ? 'claim' : 'unclaim', ...a], { encoding: 'utf8' });
  process.stdout.write(r.stdout); process.stderr.write(r.stderr);
  try { mirrorClaims(); } catch { /* the mirror follows on the next tick */ }
  process.exit(/^TAKEN/.test(r.stdout) ? 1 : r.status ?? 0);
}
if (cmd === 'sessions') {
  if (a[0] === 'backfill') { console.log(`${sessions.backfill()} session(s) added from the jobs table`); process.exit(0); }
  if (a.includes('--json')) { console.log(JSON.stringify(sessions.boardList())); process.exit(0); } // what the web board's Sessions page shows
  const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
  const rows = sessions.list({ limit: Number(a.find((x) => /^\d+$/.test(x))) || 20, status: opt('--status'), task: opt('--task') });
  for (const x of rows) console.log(`${x.status.padEnd(10)} ${x.routine.padEnd(24)} ${local(x.started_at ?? x.created_at)}  ${x.tasks.join(',') || '-'}  ${x.messages} msg  ${x.id}  ${(x.reason ?? '').slice(0, 80)}`);
  if (!rows.length) console.log('no sessions recorded yet (pnpm hq sessions backfill fills the history)');
  process.exit(0);
}
if (cmd === 'session') {
  const d = a[0] ? sessions.detail(a[0]) : null;
  if (!d) { console.error(a[0] ? `no session ${a[0]}` : 'usage: hq session ID'); process.exit(a[0] ? 1 : 2); }
  console.log(`${d.id} · ${d.routine} · ${d.status}${d.result ? ` (${d.result})` : ''} · ${local(d.started_at ?? d.created_at)} → ${local(d.ended_at) || 'now'}\nreason: ${d.reason ?? '-'}\ntasks: ${d.tasks.join(', ') || '-'}\n`);
  for (const m of d.messages) console.log(`${m.kind === 'tool' ? '  →' : m.kind === 'error' ? '  ✗' : m.role === 'user' ? 'USER' : 'AGENT'} ${m.kind === 'text' ? m.text.slice(0, 600) : m.text}`);
  process.exit(0);
}
if (cmd === 'claims') mirrorClaims();
const s = snapshot();
if (cmd === 'digest') { for (const l of digest(s)) console.log(l); process.exit(0); }
if (cmd === 'flow') {
  const f = flow(s);
  if (a.includes('--json')) { console.log(JSON.stringify(f)); process.exit(0); }
  console.log(`${f.rule}${f.violations.length ? `\nVIOLATIONS: ${f.violations.join('; ')}` : ''}`);
  for (const st of f.stages) {
    console.log(`\n${st.label}: ${st.what}`);
    for (const g of st.agents) console.log(`  ${g.id} [${g.kind}, ${g.model}] ${g.state}${g.sessions > 1 ? ` x${g.sessions}` : ''} · reviewed by ${g.reviewedBy}${g.job ? ` · job #${g.job.id}: ${g.job.reason}${g.job.waits ? ` (waits: ${g.job.waits})` : ''}` : ''}${g.last ? ` · last run ${local(g.last.at)} ${g.last.who ?? ''}: ${g.last.item}` : ''}`);
  }
  console.log(`\nAwaiting QA: ${f.awaitingQa} handed run(s)`);
  process.exit(0);
}
if (cmd === 'claims') {
  for (const x of s.slots) console.log(`slot ${x.slot} running since ${local(x.since)}${x.run_id ? ` (${x.run_id})` : ''}`);
  for (const c of s.claims) console.log(`claim ${c.key} by ${c.owner}, until ${local(c.expires)}${c.what ? `: ${c.what}` : ''}`);
  if (!s.claims.length && !s.slots.length) console.log('no claims, no running slots');
  process.exit(0);
}
if (cmd !== 'status') { console.error('usage: hq status|digest|flow [--json]|claims|claim KEY [NOTE]|release KEY|sessions [N|backfill]|session ID'); process.exit(2); }

const out = [];
out.push(`Coordinator: ${s.beat === null ? 'never ticked on this machine (bash scripts/quality/install-coordinator.sh)' : `last tick ${ago(s.beat)}`}${s.limit ? ` · USAGE LIMIT until ${local(s.limit)}: nothing starts` : ''}`);
if (s.seat) out.push(`Seat: ${s.seat}`);
if (s.dailySessions) out.push(`Daily sessions: ${s.dailySessions}`);
// the lead's view (lead.mjs): what the runs achieved, what stays stuck across runs (the coordinator's last read), the lead's queue
let stuck = []; try { stuck = JSON.parse(cursor('lead:signals') ?? '[]'); } catch { /* not computed yet */ }
const asg = assignments().filter((x) => ['open', 'taken'].includes(x.status));
out.push(outcomeLine(outcomeTable(readJsonl('runs.jsonl'))));
try { const calm = JSON.parse(cursor('lead:steady') ?? 'null'); if (calm) out.push(`Lead review: ${calm.ok ? 'steady, twice a day' : 'every 3 h, not steady yet'} · ${calm.why}`); } catch { /* not computed yet */ }
out.push('', `Needs attention (${s.findings.length + stuck.length})`, ...(s.findings.length + stuck.length ? [...s.findings.map((f) => `  ${f.kind} ${f.text}`), ...stuck.map((x) => `  STUCK ${x.kind} ${x.key}: ${x.text}`)] : ['  nothing']));
out.push('', `Assignments (${asg.length})`, ...(asg.length ? asg.map((x) => `  ${x.id} [${x.status}] → ${x.to} p${x.priority} · ${x.item} · ${x.brief.slice(0, 120)}`) : ['  none: the lead\'s queue is empty']));
out.push('', `Running (${s.running.length})`, ...(s.running.length ? s.running.map((j) => `  #${j.id} ${j.routine} since ${local(j.started_at)} · ${j.reason} · claude --resume ${j.session}`) : ['  none']));
out.push('', `Queued (${s.queued.length})`, ...(s.queued.length ? s.queued.map((j) => `  #${j.id} ${j.routine} p${j.priority} owed since ${local(j.created_at)} · ${j.reason} · waits: ${s.deferred[j.id] ?? (j.not_before && Date.parse(j.not_before) > Date.now() ? `not before ${local(j.not_before)}` : 'the next tick')}`) : ['  none']));
out.push('', `Slots and claims (${s.slots.length} + ${s.claims.length})`, ...s.slots.map((x) => `  slot ${x.slot} since ${local(x.since)}${x.run_id ? ` (${x.run_id})` : ''}`), ...s.claims.map((c) => `  ${c.key} by ${c.owner}${c.what ? `: ${c.what}` : ''}`));
out.push('', 'Channels', ...(s.sources.length ? s.sources.map((x) => `  ${x.name}: ${x.state}${x.ageMin === null ? '' : `, last good ${x.ageMin} min ago`}${x.last_error ? ` · ${x.last_error}` : ''}`) : ['  none read yet']));
out.push('', 'Last run of each agent (runs in 24 h)', ...(s.runs.length ? s.runs.map((r) => `  ${r.agent} (${r.day}): ${local(r.at)} ${r.who ?? ''} · ${r.item} · ${r.result ?? ''}`) : ['  none']));
out.push('', 'Finished jobs (latest)', ...(s.finished.length ? s.finished.slice(0, 8).map((j) => `  #${j.id} ${j.routine} ${local(j.ended_at)} · ${j.reason} · ${j.note ?? ''}`) : ['  none']));
console.log(out.join('\n'));
