#!/usr/bin/env node
// Rebuilds STATUS.md (in the quality state folder) from the bounded logs: what is stuck and for how long,
// whether every routine ran on time, whether quality and cost go the right way. No model.
//   status.mjs              write STATUS.md, print one summary line
//   status.mjs --publish    also put it in the body of the pinned hq issue "[Agent-Team] Status" (the owner reads it on the phone)
//   status.mjs --weekly     also write metrics/<YYYY>-W<ww>.md (≤ 25 lines; the Monday retro duty)
import { existsSync, readFileSync } from 'node:fs';
import { appendJsonl, args, gh, median, p, readJsonl, writeState } from './lib.mjs';
import { lessons, redoItems } from './quality.mjs';

const o = args(process.argv.slice(2));
const now = new Date();
const runs = readJsonl('runs.jsonl');
const grades = readJsonl('grades.jsonl');
const days = (iso) => Math.floor((now - new Date(iso)) / 864e5);
const hoursAgo = (iso) => Math.round((now - new Date(iso)) / 36e5);
const isoWeek = (iso) => {
  const d = new Date(iso);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const y = d.getUTCFullYear();
  return `${y}-W${String(Math.ceil(((d - Date.UTC(y, 0, 1)) / 864e5 + 1) / 7)).padStart(2, '0')}`;
};
const total = (r) => (r.tokens ? r.tokens.in + r.tokens.cached : NaN);
const MAX_GAP_H = { shift: 2, supervisor: 9 };

const out = ['# Agent team status', '', `Generated ${now.toISOString().slice(0, 16)}Z by \`scripts/quality/status.mjs\` from the last 35 days of logs. Do not edit by hand.`, ''];

// 0. For the owner: only what he must decide or do. The watchdog's alerts (tick.mjs: the 12 h cycle missing, protected drift) and the digest the
// 12 h review wrote (patches waiting, drift, escalations). Nothing to decide: no section.
const forKen = ['ALERT.md', 'digest.md'].map((f) => (existsSync(p(f)) ? readFileSync(p(f), 'utf8').trim() : '')).filter(Boolean).join('\n');
if (forKen) out.push('## For the owner (decide or run)', '', forKen, '');

// 1. Escalated and stuck: the loop limit hit, rollback candidates, then open redo by age.
const items = redoItems().filter((i) => i.status !== 'closed');
const order = (i) => (i.status === 'escalated' ? 0 : i.severe ? 1 : 2);
items.sort((a, b) => order(a) - order(b) || (a.opened < b.opened ? -1 : 1));
out.push(`## Stuck now (${items.length})`, '');
if (!items.length) out.push('Nothing stuck.');
else {
  out.push('| Item | Days | State | Owner | What |', '|---|---|---|---|---|');
  for (const i of items.slice(0, 15)) out.push(`| ${i.id} | ${days(i.opened)} | ${i.status === 'escalated' ? '**escalated (the owner)**' : i.severe ? '**rollback candidate**' : `${i.status}, round ${i.round}`} | ${i.to} | ${i.kind}: ${String(i.found).replace(/\|/g, '/').slice(0, 140)} |`);
  if (items.length > 15) out.push(`| … | | ${items.length - 15} more | | |`);
}

// 2. Routines on time?
const latest = {};
for (const r of runs) latest[r.routine] = r;
out.push('', '## Routines', '', '| Routine | Last run | Late? |', '|---|---|---|');
for (const [id, max] of Object.entries(MAX_GAP_H)) {
  const r = latest[id];
  out.push(`| ${id} | ${r ? `${r.at.slice(0, 16)}Z (${hoursAgo(r.at)} h ago)` : 'never logged'} | ${!r ? 'never logged' : hoursAgo(r.at) > max ? `**yes** (limit ${max} h)` : 'no'} |`);
}

// 3. Trend per ISO week: quality up, cost flat or down.
const weeks = [...new Set([...runs, ...grades].map((x) => isoWeek(x.at)))].sort().slice(-6);
const rows = [];
for (const w of weeks) {
  const rw = runs.filter((r) => isoWeek(r.at) === w && r.routine === 'shift');
  const work = rw.filter((r) => r.result === 'done');
  const gw = grades.filter((g) => isoWeek(g.at) === w);
  const ps = gw.reduce((s, g) => s + g.pass, 0);
  const ms = gw.reduce((s, g) => s + g.miss, 0);
  const sum = (k) => gw.reduce((s, g) => s + (g[k] ?? 0), 0);
  const tok = median(work.map(total));
  rows.push(`| ${w} | ${rw.length} | ${work.length} | ${ps + ms ? `${Math.round((100 * ps) / (ps + ms))}%` : '-'} | ${ms} | ${sum('redo_opened')} / ${sum('redo_closed')} | ${sum('escalated')} | ${median(work.map((r) => r.calls)) ?? '-'} | ${tok ? `${(tok / 1e6).toFixed(1)}M` : '-'} |`);
}
out.push('', '## Trend (per ISO week)', '', '| Week | Shift runs | With a change | Graded pass | Misses | Redo opened / closed | Escalated | Median calls | Median tokens |', '|---|---|---|---|---|---|---|---|---|', ...(rows.length ? rows : ['| - | no runs logged yet | | | | | | | |']));
const ls = lessons();
const gated = ls.filter((l) => l.gate !== 'none').length;
const debt = ls.filter((l) => l.seen >= 2 && l.gate === 'none');
out.push('', `Lessons: ${ls.length}, ${gated} with a machine gate (${ls.length ? Math.round((100 * gated) / ls.length) : 0}%). Debt (seen twice, no gate): ${debt.map((l) => l.id).join(', ') || 'none'}.`);
const cats = {};
for (const g of grades.filter((x) => days(x.at) < 28)) for (const [k, n] of Object.entries(g.categories ?? {})) cats[k] = (cats[k] ?? 0) + n;
const top = Object.entries(cats).sort((a, b) => b[1] - a[1]);
out.push(`Misses by kind, last 4 weeks (fix the top one first): ${top.map(([k, n]) => `${k} ${n}`).join(' · ') || 'none yet'}.`);
const props = readJsonl('proposals.jsonl');
const closedP = new Set(props.filter((x) => x.status !== 'open').map((x) => x.commit));
out.push(`Open self-change bets: ${props.filter((x) => x.status === 'open' && !closedP.has(x.commit)).map((x) => `${x.commit.slice(0, 7)} ${x.metric} ${x.direction} (day ${days(x.since)})`).join(' · ') || 'none'}.`, '');
const text = out.join('\n');
writeState('STATUS.md', text);

if (o.weekly) {
  const w = isoWeek(now.toISOString());
  const body = [`# Week ${w}`, '', rows.at(-1) ? `| Week | Shift runs | With a change | Graded pass | Misses | Redo o/c | Esc | Calls | Tokens |\n|---|---|---|---|---|---|---|---|---|\n${rows.at(-1)}` : 'no runs', '', `Misses by kind: ${top.map(([k, n]) => `${k} ${n}`).join(' · ') || 'none'}`, `Stuck: ${items.length} (escalated ${items.filter((i) => i.status === 'escalated').length})`, `Lessons gated: ${gated}/${ls.length}; debt: ${debt.length}`];
  if (body.join('\n').split('\n').length > 25) throw new Error('weekly metrics over 25 lines');
  writeState(`metrics/${w}.md`, body.join('\n') + '\n');
}

if (o.publish) {
  const title = '[Agent-Team] Status';
  const list = gh(['issue', 'list', '-R', 'your-org/ops', '--state', 'open', '--search', `"${title}" in:title`, '--json', 'number,title', '-q', `.[] | select(.title == "${title}") | .number`]);
  let n = list?.trim().split('\n')[0];
  if (!n && list !== null) n = gh(['issue', 'create', '-R', 'your-org/ops', '--title', title, '--body', text])?.trim().match(/(\d+)$/)?.[1];
  else if (n) gh(['issue', 'edit', n, '-R', 'your-org/ops', '--body', text]);
  if (n) appendJsonl('published.jsonl', { issue: Number(n) });
  console.log(`status: published to hq #${n ?? '? (gh unreadable)'}`);
}
console.log(`status: ${items.length} stuck (${items.filter((i) => i.status === 'escalated').length} escalated), ${weeks.length} weeks of trend, ${debt.length} lesson debts`);
