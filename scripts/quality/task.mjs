#!/usr/bin/env node
// The task standard of the agents' own board (TASKS.md rows and inbox lines), in code (agent-team/quality.md).
// A task is short (≤ 2000 chars), names its owner role (agent-team/roles.md), the number it moves (metric:),
// the problem, the fix, and a done-when of 3–5 observable checks "(1) …; (2) …; (3) …".
//   task.mjs add --section "## 2." --title T --priority high|normal|low --role R --metric M --problem P --fix F
//                --done "(1) …; (2) …; (3) …" [--run-id ID] [--dry-run]
//        validates, writes the row at the end of that TASKS.md section with the next free T- id, logs tasks-added.jsonl.
//        When the board lives in the database (config/tasks.json "db", scripts/board-text.mjs) the row goes to the store
//        instead and the store gives the id (`pnpm task:db add`): two sessions can no longer take the same id.
//   task.mjs inbox --role R --problem P --fix F --done "(1) …" [--run-id ID]   appends a validated inbox line
//   task.mjs check [FILE]   validates every row from T-379 on (exit 1 on any miss; part of pnpm lint). Without FILE it reads
//        the board where it lives; a store that cannot be reached (CI has no key) passes with a line saying so, because
//        each write to the store runs these same checks first (src/pipeline/task-db.ts).
// Agent-created tasks go only through `add`/`inbox`; the supervisor flags rows with no tasks-added.jsonl line.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, ROOT } from './lib.mjs';
import { boardSource, boardText, taskDb } from '../board-text.mjs';

export const FIRST_CHECKED = 379; // rows before the standard existed keep their shape
export const ROLES = ['po', 'dev', 'qa', 'ux', 'ceo', 'growth', 'ops', 'data', 'cfo'];

export function taskRows(md) {
  return md
    .split('\n')
    .map((text) => ({ text, m: text.match(/^- \[[ ~x!]\] \*\*(T-(\d+))\b/) }))
    .filter((x) => x.m)
    .map(({ text, m }) => ({ id: m[1], n: Number(m[2]), text }));
}

export function taskErrors(text) {
  const e = [];
  const len = [...text].length;
  if (len > 2000) e.push(`${len} chars (max 2000): cut it, keep the evidence and the checks`);
  const role = text.match(/· role: (\w+)/)?.[1];
  if (!role || !ROLES.includes(role)) e.push(`needs "role: <${ROLES.join('|')}>" (the agent role that owns it)`);
  for (const f of ['metric:', 'problem:', 'fix:', 'done when:']) if (!text.includes(f)) e.push(`lacks "${f}"`);
  const done = text.split('done when:')[1] ?? '';
  const checks = (done.match(/\(\d+\)\s*\S/g) ?? []).length;
  if (checks < 3 || checks > 5) e.push(`done when has ${checks} "(n)" checks (need 3-5 observable ones)`);
  return e;
}

function nextId() {
  const all = [readFileSync(join(ROOT, 'TASKS.md'), 'utf8')];
  try {
    all.push(readFileSync(join(ROOT, 'logs/tasks-done.md'), 'utf8'));
  } catch {
    /* no archive yet */
  }
  const ns = all.flatMap((t) => [...t.matchAll(/\bT-(\d{3,})\b/g)].map((m) => Number(m[1])));
  return `T-${Math.max(FIRST_CHECKED - 1, ...ns) + 1}`;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = args(rest);
  const die = (m) => {
    console.error(`task: refused: ${m}`);
    process.exit(1);
  };
  if (cmd === 'add' || cmd === 'inbox') {
    const fields = cmd === 'add' ? ['title', 'role', 'metric', 'problem', 'fix', 'done'] : ['role', 'problem', 'fix', 'done'];
    for (const k of fields) if (typeof o[k] !== 'string') die(`--${k} is required`);
    const day = new Date().toLocaleDateString('en-CA');
    if (cmd === 'add') {
      if (typeof o.section !== 'string') die('--section "## N." names the TASKS.md section');
      const inStore = boardSource(ROOT) === 'db';
      let id = inStore ? '{id}' : nextId();
      const row = `- [ ] **${id} [Agent-Team] ${o.title}** · ${o.priority ?? 'normal'} · role: ${o.role} · added: ${day} · metric: ${o.metric} · problem: ${o.problem} · fix: ${o.fix} · done when: ${o.done}`;
      const errs = taskErrors(row);
      if (errs.length) die(`\n- ${errs.join('\n- ')}`);
      if (inStore) {
        if (!o.dryRun) {
          const r = taskDb(ROOT, ['add', `--section=${o.section}`, `--row=${row}`]);
          id = /task:db add: (T-\d+)/.exec(r.out)?.[1];
          if (!r.ok || !id) die(`the store did not take the row: ${r.error ?? r.out}`);
          appendJsonl('tasks-added.jsonl', { id, run_id: o.runId ?? null, role: o.role, chars: [...row].length });
        }
        console.log(`task: ${o.dryRun ? 'would add a row (the store gives the id)' : `added ${id}`} (${[...row].length} chars)`);
        return;
      }
      const file = join(ROOT, 'TASKS.md');
      const lines = readFileSync(file, 'utf8').split('\n');
      const start = lines.findIndex((l) => l.startsWith(o.section));
      if (start < 0) die(`no section starting with "${o.section}"`);
      let end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
      if (end < 0) end = lines.length;
      while (end > start + 1 && lines[end - 1].trim() === '') end--;
      if (!o.dryRun) {
        lines.splice(end, 0, row);
        writeFileSync(file, lines.join('\n'));
        appendJsonl('tasks-added.jsonl', { id, run_id: o.runId ?? null, role: o.role, chars: [...row].length });
      }
      console.log(`task: ${o.dryRun ? 'would add' : 'added'} ${id} (${[...row].length} chars)`);
    } else {
      const line = `- [ ] ${day} [Agent-Team] (${o.role}) problem: ${o.problem} · fix: ${o.fix} · role: ${o.role} · metric: ${o.metric ?? 'quality'} · done when: ${o.done}`;
      const errs = taskErrors(line);
      if (errs.length) die(`\n- ${errs.join('\n- ')}`);
      if (!o.dryRun) {
        const file = join(ROOT, 'agent-team/inbox.md');
        writeFileSync(file, readFileSync(file, 'utf8').replace(/\n*$/, '\n') + line + '\n');
        appendJsonl('tasks-added.jsonl', { id: `inbox-${day}-${o.role}`, run_id: o.runId ?? null, role: o.role, chars: [...line].length });
      }
      console.log(`task: inbox line ${o.dryRun ? 'valid' : 'added'} (${[...line].length} chars)`);
    }
  } else if (cmd === 'check') {
    // The board in the database: a row written into TASKS.md (an old checkout, a rebase that kept "its rows") would be a
    // second board that no command updates. It fails here, on the PR that brings it.
    if (!o._[0] && boardSource(ROOT) === 'db') {
      const stray = [...readFileSync(join(ROOT, 'TASKS.md'), 'utf8').matchAll(/^- \[.\] \*\*([TN]-\d+)/gm)].map((m) => m[1]);
      if (stray.length) {
        console.error(`task-standard: TASKS.md holds ${stray.length} row(s) (${stray.slice(0, 6).join(', ')}) but the board lives in the database (config/tasks.json)\n  fix: take the rows out of TASKS.md; add a row with scripts/quality/task.mjs add, change one with pnpm task:db status|note|set (TASKS.md §0.1)`);
        process.exit(1);
      }
    }
    let text;
    try {
      text = o._[0] ? readFileSync(o._[0], 'utf8') : boardText(ROOT);
    } catch (e) {
      if (o._[0] || boardSource(ROOT) !== 'db') throw e;
      console.log(`task-standard: ok for TASKS.md; the rows live in the store, not reachable here (${String(e.message).slice(0, 120)}), and were checked when written`);
      text = readFileSync(join(ROOT, 'TASKS.md'), 'utf8');
    }
    const bad = taskRows(text)
      .filter((t) => t.n >= FIRST_CHECKED)
      .flatMap((t) => taskErrors(t.text).map((e) => `${t.id}: ${e}`));
    for (const b of bad) console.error(`task-standard: ${b}\n  fix: rewrite the row with scripts/quality/task.mjs add (agent-team/quality.md "Task standard")`);
    if (bad.length) process.exit(1);
    console.log('task-standard: ok');
  } else {
    console.error('task.mjs add|inbox|check');
    process.exit(2);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
