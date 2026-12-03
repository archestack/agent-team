// Open board tasks on stories of an urgent or high epic in roadmap.yaml, urgent first, in story order
// (the owner 2026-10-26: a shift that sees one takes it before inbox, PRs, Next up and roles; shift.md 2b).
// Prints `HIGH <id> [<state>] <title> · deps: <deps>` per task, or `HIGH none`. A row that says `· wait on: <who/what>` prints as
// `BLOCKED <id> on <what>` (the owner 2026-11-28: shifts re-read rows that wait on the owner or another PR and reported "nothing moves" 8 times).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardText } from './board-text.mjs';
// yaml is loaded only when a roadmap arrives as text: the selftest imports this file on a scratch export with no node_modules
const YAML = await import('yaml').then((m) => m.default).catch(() => null);

const RANK = { urgent: 0, high: 1 };

/** Pure: the open rows of urgent/high epics -> [{ kind: 'HIGH' | 'BLOCKED' | 'WAIT', id, state, title, epic, priority, deps, on, until }], urgent first. */
export function highRows({ roadmap, tasks, today = new Date().toISOString().slice(0, 10) }) {
  const map = typeof roadmap === 'string' ? YAML.parse(roadmap) : roadmap;
  const lines = tasks.split('\n');
  const epics = (map.epics ?? map)
    .filter((e) => e && e.priority in RANK && e.status !== 'parked' && e.status !== 'done')
    // the owner 2026-11-27: income first. Inside one priority the revenue epic (E10) comes before the rest, then roadmap order.
    .sort((a, b) => RANK[a.priority] - RANK[b.priority] || Number(b.metric === 'revenue') - Number(a.metric === 'revenue'));
  const out = [];
  for (const epic of epics)
    for (const story of epic.stories ?? [])
      for (const id of story.tasks ?? []) {
        if (!id.startsWith('T-')) continue;
        const row = lines.find((l) => new RegExp(`^- \\[[ ~!]\\] \\*\\*${id} `).test(l));
        if (!row) continue; // closed: not in TASKS.md
        const base = { id, state: row.slice(3, 4), title: /\*\*T-\d+ (.+?)\*\*/.exec(row)?.[1] ?? '', epic: epic.id, priority: epic.priority, deps: /· deps: (.+?)(?: · |$)/.exec(row)?.[1] ?? '—' };
        // A row whose only open step is a later check date says `· wait until YYYY-MM-DD` (po 2026-11-25:
        // T-344 was claimed twice in one day for a check that was not due). It prints as WAIT, not HIGH,
        // until that day, then HIGH again.
        const until = /· wait until (\d{4}-\d{2}-\d{2})/.exec(row)?.[1];
        const on = /· wait on: (.+?)(?: · |$)/.exec(row)?.[1];
        if (until && until > today) out.push({ ...base, kind: 'WAIT', until });
        else if (on) out.push({ ...base, kind: 'BLOCKED', on: on.slice(0, 120) });
        else out.push({ ...base, kind: 'HIGH' });
      }
  return out;
}

/** Pure: the lines the gate prints. One WAIT line (token-cost 2026-11-28: ids and earliest date, no shift acts on a title it must skip). */
export function highLines(rows) {
  const of = (kind) => rows.filter((r) => r.kind === kind);
  const high = of('HIGH').map((r) => `HIGH ${r.id} [${r.state}] ${r.title} (${r.epic} ${r.priority}) · deps: ${r.deps.slice(0, 160)}`);
  const waiting = of('WAIT');
  return [
    ...(high.length ? high : ['HIGH none']),
    ...of('BLOCKED').map((r) => `BLOCKED ${r.id} on ${r.on}`),
    ...(waiting.length ? [`WAIT ${waiting.length} rows not due (earliest ${waiting.map((w) => w.until).sort()[0]}): ${waiting.map((w) => w.id).join(' ')}`] : []),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  console.log(highLines(highRows({ roadmap: readFileSync(join(root, 'roadmap.yaml'), 'utf8'), tasks: boardText(root) })).join('\n'));
}
