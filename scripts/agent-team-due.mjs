#!/usr/bin/env node
// Which recurring duty of the agent team is due now (agent-team/schedule.yaml).
//   node scripts/agent-team-due.mjs take      → "DUE <id>" plus its playbooks and note, recorded at once so an
//                                               overlapping shift cannot take it too; or "NONE"
//   node scripts/agent-team-due.mjs           → the same, read-only (nothing recorded)
//   node scripts/agent-team-due.mjs take --lean → the same, but only duties marked `lean: true`
//                                               (by hand only: no LEAN shifts since 2026-11-12)
//   node scripts/agent-team-due.mjs take <id> → takes that duty when it is due (the coordinator's job names it), else the first due
//   node scripts/agent-team-due.mjs all       → read-only: one "DUE <id> <last run, ISO, or never>" line for EVERY duty due now, or
//                                               "NONE" (the coordinator offers each one: the first due duty must not hide the rest)
//   node scripts/agent-team-due.mjs done <id> → records a run by hand
// Times are the Mac's local time. One plain command, so an unattended run never stops on a prompt.
import { mkdirSync, readFileSync, rmdirSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Shared by every shift's worktree, so it lives outside any checkout.
const STATE = process.env.AGENT_TEAM_STATE ?? join(homedir(), '.cache', 'archestack-agent-team');
const { duties } = parse(readFileSync(join(ROOT, 'agent-team/schedule.yaml'), 'utf8'));

const pad = (n) => String(n).padStart(2, '0');
const day = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const lastRun = (id) => {
  const f = join(STATE, id);
  return existsSync(f) ? new Date(readFileSync(f, 'utf8').trim()) : null;
};

function isDue(d, now) {
  const today = day(now);
  if (d.from && hhmmOrDate(d.from) > `${today}T${hhmm(now)}`) return false;
  if (d.until && String(d.until) < today) return false;
  if (d.days && !d.days.includes(now.getDay() === 0 ? 7 : now.getDay())) return false;
  if (d.window) {
    const [a, b] = d.window.split('-');
    if (hhmm(now) < a || hhmm(now) >= b) return false;
  }
  const runs = [d.id, ...(d.shares ?? [])].map(lastRun).filter(Boolean);
  const last = runs.length ? new Date(Math.max(...runs)) : null;
  if (!last) return true;
  if (d.every === 'once') return false;
  if (d.every === 'day') return day(last) !== today;
  const hours = Number(/^hours:(\d+)$/.exec(d.every)?.[1]);
  return now - last >= hours * 3_600_000;
}
// "2026-10-20" or "2026-10-20T14:30", as YAML may hand back a Date for the first form.
function hhmmOrDate(v) {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
}

const record = (id) => {
  mkdirSync(STATE, { recursive: true });
  writeFileSync(join(STATE, id), `${new Date().toISOString()}\n`);
};
// Shifts overlap: check-and-record runs under one lock directory (mkdir is atomic).
const LOCK = '/tmp/archestack-agent-team-due.lock';
async function locked(fn) {
  for (let i = 0; i < 50; i += 1) {
    try {
      mkdirSync(LOCK);
      try {
        return fn();
      } finally {
        rmdirSync(LOCK);
      }
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      await sleep(200);
    }
  }
  throw new Error(`${LOCK} held for 10 s: remove it if no shift is running`);
}

const [cmd, id] = process.argv.slice(2);
const lean = process.argv.includes('--lean');
if (cmd === 'done') {
  if (!duties.some((d) => d.id === id)) throw new Error(`unknown duty: ${id}`);
  record(id);
  console.log(`recorded ${id}`);
} else if (cmd === 'all') {
  const now = new Date();
  const due = duties.filter((d) => isDue(d, now));
  if (!due.length) console.log('NONE');
  for (const d of due) console.log(`DUE ${d.id} ${lastRun(d.id)?.toISOString() ?? 'never'}`);
} else {
  const due = await locked(() => {
    const now = new Date();
    const open = duties.filter((d) => (!lean || d.lean) && isDue(d, now));
    const found = open.find((d) => d.id === id) ?? open[0];
    if (found && cmd === 'take') record(found.id);
    return found;
  });
  if (!due) console.log('NONE');
  else {
    console.log(`DUE ${due.id}`);
    for (const j of due.jobs) console.log(`job: agent-team/playbooks/${j}`);
    if (due.note) console.log(`note: ${due.note}`);
  }
}
