#!/usr/bin/env node
// End-of-day digest for the owner (EXPECTATIONS.md E4). No model for the facts; the supervisor adds one recommendation per decision and sends ONE
// message: a comment on the pinned "[Agent-Team] Status" hq issue (a comment by the bot account is what mails the owner; no Slack here).
//   eod.mjs due            print "due <day>" when today has runs, no digest was sent for it and it is 19:00 or later (local); else nothing
//   eod.mjs facts          print today's facts: done, decide, stuck, risks, expectations moved
//   eod.mjs send -         read the message from stdin (at most 12 lines, 1500 chars), comment on the pinned issue, then mark
//   eod.mjs mark "<line>"  record that today's digest went out (eod.jsonl), which ends the day's job
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendJsonl, args, gh, local, p, readJsonl, ROOT } from './lib.mjs';
import { proposals } from './protected-lib.mjs';
import { redoItems } from './quality.mjs';

const short = (s, n = 150) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const readState = (f) => (existsSync(p(f)) ? readFileSync(p(f), 'utf8').trim() : '');
export const dayOf = (iso) => local(new Date(iso)).day;

/** Pure: the day's facts from the run log and friends, so selftest can feed them. */
export function facts({ day, runs, probes, redo, patches, digest, alert, humanTop = [], scout = [] }) {
  const today = runs.filter((r) => dayOf(r.at) === day && r.routine !== 'supervisor' && r.result !== 'no-change');
  const cited = new Set();
  for (const r of today) for (const m of String(r.did ?? '').matchAll(/Advanced:\s*(E\d+(?:\s*,\s*E\d+)*)/gi)) for (const id of m[1].match(/E\d+/g)) cited.add(id);
  const out = [`# End of day ${day} (facts; add a recommendation to every decision; send at most 12 lines)`, '', `## Done (${today.length} working runs)`];
  const done = [...new Set(today.map((r) => `${short(r.item, 40)}: ${short((String(r.did ?? '').match(/did:\s*([^·]+)/i) ?? [])[1] ?? r.did, 110)}${r.links ? ` ${String(r.links).split(' ')[0]}` : ''}`))];
  out.push(...(done.length ? done.slice(0, 8).map((x) => `- ${x}`) : ['- nothing shipped']), `- expectations moved: ${[...cited].sort().join(', ') || 'none cited'}`);
  const need = [];
  for (const l of digest.split('\n').filter(Boolean)) need.push(l.replace(/^- /, ''));
  for (const x of patches) need.push(x.legacy ? `old patch ${x.id}: node scripts/quality/protected.mjs migrate ${x.id}` : `proposal ${x.id} waits: merge ${x.url}`);
  for (const i of redo.filter((x) => x.status === 'escalated')) need.push(`escalated ${i.id}: ${short(i.found ?? i.what, 90)}`);
  for (const l of humanTop.slice(0, 3)) need.push(`HUMAN-TASKS: ${short(l, 110)}`);
  for (const l of scout) need.push(`scout: ${short(l, 110)}`);
  out.push('', '## Decide (the owner)', ...(need.length ? need.slice(0, 8).map((x) => `- ${x}`) : ['- nothing']));
  const open = redo.filter((x) => !['closed', 'done'].includes(x.status)).sort((a, b) => (a.opened < b.opened ? -1 : 1));
  const stuck = open.slice(0, 4).map((i) => `${i.id} ${i.status}${i.round ? ` r${i.round}` : ''} since ${String(i.opened).slice(0, 10)}: ${short(i.found ?? i.what, 80)}`);
  out.push('', '## Stuck', ...(stuck.length ? stuck.map((x) => `- ${x}`) : ['- nothing']));
  const bad = probes.filter((x) => dayOf(x.at) === day && !x.ok);
  const risks = [...(alert ? alert.split('\n').filter(Boolean).map((l) => l.replace(/^- /, '')) : []), ...(bad.length ? [`probe failed ${bad.length} of ${probes.filter((x) => dayOf(x.at) === day).length} checks today (${short(bad.at(-1).failing?.join('; '), 100)})`] : [])];
  out.push('', '## Risks', ...(risks.length ? risks.map((x) => `- ${x}`) : ['- none seen']));
  return { text: out.join('\n'), working: today.length };
}

export function due({ day, hour, runs, sent }) {
  if (hour < 19 || sent.some((x) => x.day === day)) return false;
  return runs.some((r) => dayOf(r.at) === day && r.routine !== 'supervisor' && r.result !== 'no-change');
}

const collect = () => {
  const { day } = local();
  const ht = existsSync(join(ROOT, 'HUMAN-TASKS.md')) ? readFileSync(join(ROOT, 'HUMAN-TASKS.md'), 'utf8').split('\n').filter((l) => /^[-*] /.test(l)).slice(0, 3) : [];
  const sd = join(p('scout'));
  const latest = existsSync(sd) ? readdirSync(sd).filter((f) => f.endsWith('.md')).sort().at(-1) : null;
  const scout = latest && latest.slice(0, 10) >= new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10) ? readFileSync(join(sd, latest), 'utf8').split('\n').filter((l) => /ask-owner/i.test(l)).slice(0, 2) : [];
  let patches = [];
  try { patches = proposals(ROOT).map((x) => ({ id: x.id, url: x.url, legacy: x.legacy })); } catch { /* none */ }
  return { day, runs: readJsonl('runs.jsonl'), probes: readJsonl('health-probe.jsonl'), redo: redoItems(), patches, digest: readState('digest.md'), alert: readState('ALERT.md'), humanTop: ht, scout };
};

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const o = args(process.argv.slice(2));
  const [cmd] = o._;
  const { day, hour } = local();
  if (cmd === 'due') {
    if (due({ day, hour, runs: readJsonl('runs.jsonl'), sent: readJsonl('eod.jsonl') })) console.log(`due ${day}`);
  } else if (cmd === 'facts') {
    console.log(facts(collect()).text);
  } else if (cmd === 'send' || cmd === 'mark') {
    let msg;
    if (cmd === 'send') {
      msg = readFileSync(0, 'utf8').trim();
      if (!msg || msg.split('\n').length > 12 || msg.length > 1500) { console.error('eod: the message must be 1 to 12 lines and at most 1500 characters'); process.exit(2); }
      const title = '[Agent-Team] Status';
      const n = gh(['issue', 'list', '-R', 'your-org/ops', '--state', 'open', '--search', `"${title}" in:title`, '--json', 'number,title', '-q', `.[] | select(.title == "${title}") | .number`])?.trim().split('\n')[0];
      if (!n || gh(['issue', 'comment', n, '-R', 'your-org/ops', '--body', `**End of day ${day}**\n\n${msg}`]) === null) { console.error('eod: could not post to the pinned status issue; the digest stays due'); process.exit(1); }
    } else msg = o._[1] ?? '';
    appendJsonl('eod.jsonl', { day, line: short(msg.split('\n')[0], 120) });
    console.log(`eod: ${cmd === 'send' ? 'posted and ' : ''}marked ${day}`);
  } else {
    console.error('usage: eod.mjs due | facts | send - | mark "<line>"');
    process.exit(2);
  }
}
