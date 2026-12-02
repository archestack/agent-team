#!/usr/bin/env node
// The task standard of the agents' own board (TASKS.md rows and inbox lines), in code (agent-team/quality.md).
// A task is short (≤ 2000 chars), names its owner role (agent-team/roles.md), the number it moves (metric:),
// the problem, the fix, and a done-when of 3–5 observable checks "(1) …; (2) …; (3) …".
//   task.mjs add --section "## 2." --title T --priority high|normal|low --role R --metric M --problem P --fix F
//                --done "(1) …; (2) …; (3) …" [--run-id ID] [--dry-run]
//        validates, writes the row at the end of that TASKS.md section with the next free T- id, logs tasks-added.jsonl
//   task.mjs inbox --role R --problem P --fix F --done "(1) …" [--run-id ID]   appends a validated inbox line
//   task.mjs check [FILE]   validates every row from T-379 on (exit 1 on any miss; part of pnpm lint)
// Agent-created tasks go only through `add`/`inbox`; the supervisor flags rows with no tasks-added.jsonl line.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, ROOT } from './lib.mjs';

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
      const id = nextId();
      const row = `- [ ] **${id} [Agent-Team] ${o.title}** · ${o.priority ?? 'normal'} · role: ${o.role} · added: ${day} · metric: ${o.metric} · problem: ${o.problem} · fix: ${o.fix} · done when: ${o.done}`;
      const errs = taskErrors(row);
      if (errs.length) die(`\n- ${errs.join('\n- ')}`);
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
    const file = o._[0] ?? join(ROOT, 'TASKS.md');
    const bad = taskRows(readFileSync(file, 'utf8'))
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
