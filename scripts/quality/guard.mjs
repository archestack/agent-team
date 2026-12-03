#!/usr/bin/env node
// PreToolUse guard for Archestack's scheduled routines (agent-team/quality.md "Guard"): it blocks out-of-role
// actions before they happen instead of grading them after. Its own hook entry in ~/.claude/settings.json
// (scripts/quality/setup.sh adds it; the matcher must list Bash, Monitor, Edit, Write, MultiEdit, NotebookEdit, WebFetch, WebSearch, Agent,
// Task and mcp__.*, `protected.mjs check` reports a matcher that misses one). It acts only in a routine session; every other session passes untouched.
// Blocking = exit 2 with the reason on stderr.
// Which routine: the tick sets ARCHESTACK_ROUTINE in the claude process env (a hook inherits it, the agent cannot rewrite it).
// The transcript's first lines are the fallback for sessions started elsewhere (the app's scheduled tasks); no tmp-file cache any more,
// because an agent can write one first.
// Fails closed (exit 2) in a session the tick started (ARCHESTACK_AGENT=1): an exception exits 1, which Claude Code reads as "not blocking".
// Tier B (config/protected.json): imports protected-lib.mjs, installed next to it as archestack-protected-lib.mjs.
/* global Buffer, URL */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const R = process.env.ARCHESTACK_HQ ?? join(homedir(), 'dev/archestack-hq');
const STUDIO = process.env.ARCHESTACK_STUDIO ?? join(homedir(), 'dev/archestack-studio');
const STATE = process.env.AGENT_TEAM_QUALITY ?? join(homedir(), '.local/state/archestack-hq/quality');
const TICK = process.env.TICK_STATE || join(homedir(), '.local/state/archestack-hq/tick');
export const ROUTINES = { 'archestack-autopilot-20m': 'shift', 'archestack-supervisor': 'supervisor', 'archestack-scout': 'scout', 'archestack-studio': 'studio', 'archestack-lead': 'lead' };

const agent = !!process.env.ARCHESTACK_AGENT;
const failClosed = (e) => {
  if (agent) {
    console.error(`archestack-guard: internal error, blocking (${e?.message ?? e})`);
    process.exit(2);
  }
  process.exit(1);
};
process.on('uncaughtException', failClosed);
process.on('unhandledRejection', failClosed);

const here = dirname(fileURLToPath(import.meta.url));
const libFile = ['protected-lib.mjs', 'archestack-protected-lib.mjs'].map((f) => join(here, f)).find((f) => existsSync(f));
if (!libFile) failClosed(new Error('protected-lib is not installed next to the guard'));
const P = await import(libFile);

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch (e) {
  if (agent) failClosed(e);
  process.exit(0);
}
const { transcript_path: tp, tool_name: tool = '', tool_input: ti = {} } = input;
// The shell's directory when the call was made (Claude Code puts it in the hook input): relative paths are resolved against it.
const startCwd = typeof input.cwd === 'string' && input.cwd.startsWith('/') ? input.cwd : null;

function routineOf() {
  const env = process.env.ARCHESTACK_ROUTINE;
  if (env && ROUTINES[env]) return ROUTINES[env];
  let head = '';
  try {
    const fd = openSync(tp, 'r');
    const buf = Buffer.alloc(60000);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    head = buf.toString('utf8', 0, n);
  } catch {
    return null;
  }
  const auto = /automated run of a scheduled task/i.test(head);
  const id = auto ? Object.keys(ROUTINES).find((r) => head.includes(`scheduled-tasks/${r}/`) || head.includes(`name=\\"${r}\\"`) || head.includes(`name="${r}"`)) : null;
  return id ? ROUTINES[id] : null;
}

const routine = routineOf();
if (!routine && agent) failClosed(new Error('a tick session whose routine is unknown'));
if (!routine) process.exit(0);
const block = (why) => {
  console.error(`archestack-guard (${routine}): blocked: ${why}. This is outside what this routine may do (agent-team/quality.md "Guard"); do it the allowed way or record it in your report.`);
  process.exit(2);
};
const under = (path, dir) => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

// ---- the token budget, enforced (the owner 2026-11-29: "handle the shifts that go over the token budget now") ----
// A session cannot read its own meter, so "at the budget, finish and report" in its job text was a wish: 8 shifts in 6 h ran 1.2-1.5M
// priced against 300k. The guard reads the meter (the session's transcript and its subagents', priced like the gate's report: input and
// cache writes, 0.1 x cache reads, 5 x output) and past the budget lets only wrap-up through: the gate, commits, pushes and PR steps,
// closing the item (assign, idea, redo, due), the board files. Past HARD x the budget only the gate and closing the item. Same numbers as
// lead.mjs TOKEN_BUDGET (selftest compares them); a routine with no budget is not metered.
const BUDGET = { shift: 300e3, lead: 200e3, supervisor: 120e3, studio: 400e3 };
// 2026-11-30: wrap-up began at 1.0 x and work stopped at 1.5 x, so a session that obeyed the guard still ended 330-450k and cost:shift
// (over 1.0 x) never cleared (lead MISS twice). Wrap-up now starts at SOFT x and only the report passes past HARD x: a session ends near its budget.
const SOFT = 0.85;
const HARD = 1.1;
function priced(file) {
  const files = [file];
  const sub = String(file).replace(/\.jsonl$/, '');
  try { for (const f of readdirSync(`${sub}/subagents`)) if (f.endsWith('.jsonl')) files.push(`${sub}/subagents/${f}`); } catch { /* no subagents */ }
  const seen = new Set(); let n = 0;
  for (const f of files) {
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.includes('"usage"')) continue;
      let j; try { j = JSON.parse(line); } catch { continue; }
      const m = j.message; const u = m?.usage;
      if (j.type !== 'assistant' || !u || !m.id || seen.has(m.id)) continue;
      seen.add(m.id);
      n += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + 0.1 * (u.cache_read_input_tokens ?? 0) + 5 * (u.output_tokens ?? 0);
    }
  }
  return Math.round(n);
}
// 2026-12-03: sessions call the gate by the path they hold (an absolute worktree path, .claude/worktrees/shift-2/scripts/..., ~/dev/...): any path ending in scripts/agent-team-gate.sh counts, no metacharacters in it
const WRAP = /^(cd\s|git-archestack\b|gh-archestack\b|(bash\s+)?[\w./~-]*scripts\/agent-team-gate\.sh\b|node\s+scripts\/(quality\/(lead|quality)\.mjs|agent-team-due\.mjs)\b|pnpm\s+(-s\s+)?tasks:archive\b|(true|echo|printf|test|\[)\b)/;
const LAST = /^(cd\s|(bash\s+)?[\w./~-]*scripts\/agent-team-gate\.sh\s+report\b|node\s+scripts\/quality\/lead\.mjs\s+(assign|idea)\s+(done|drop|kill|keep)\b)/;
const BOARD = /(^|\/)(TASKS|HUMAN-TASKS)\.md$|\/agent-team\/(inbox|revenue-ideas|growth-ideas)\.md$/;
// The commands of one Bash call, cut at && || ; and newline outside quotes only: a report's own text ("found: x; did: y") is one argument,
// not a second command (2026-11-30: three lead sessions past their budget had every closing report refused and left no record).
function segments(c) {
  const s = String(c); const out = []; let cur = ''; let q = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && q !== "'") { cur += ch + (s[++i] ?? ''); continue; }
    if (q) { if (ch === q) q = ''; cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    const two = s.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i++; continue; }
    if (ch === ';' || ch === '\n') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim().replace(/^\(+/, '')).filter(Boolean);
}
if (BUDGET[routine] && tp) {
  const used = priced(tp); const b = BUDGET[routine];
  if (used > SOFT * b) {
    const hard = used > HARD * b; const rule = hard ? LAST : WRAP;
    const ok = tool === 'Bash' ? segments(ti.command).every((s) => rule.test(s))
      : ['Edit', 'Write', 'MultiEdit'].includes(tool) ? !hard && BOARD.test(String(ti.file_path ?? ''))
      : false;
    if (!ok) block(`token budget spent: ${Math.round(used / 1e3)}k of ${Math.round(b / 1e3)}k priced (wrap-up from ${Math.round(SOFT * b / 1e3)}k) for a ${routine} session. ${hard
      ? `Past ${HARD} x the budget only the gate's report and \`lead.mjs assign done|drop\` pass: report now and end`
      : 'Wrap up now: commit and push what works (git-archestack, gh-archestack), close your item (lead.mjs assign done|drop, quality.mjs redo, agent-team-due.mjs, TASKS.md), run the gate\'s report, and leave the rest as a new item (one command per call, no pipes into other tools)'}`);
  }
}

const FENCE = P.fence(R);
const PROPOSE = 'Write the edited copy to a scratch file under /tmp and run `node scripts/quality/protected.mjs propose <id> "<title>" "<why, metric, risk>" <rel file>=<copy>`: it opens a pull request that you merge once every check is green (the owner reviews it afterwards)';

// Fences outside the repo: the agent's own settings, rulebook, skills, hooks, the launchd schedule and the old snapshot folder.
const OUTSIDE = /(^|[\s"'=:(])(~|\$HOME|\$\{HOME\}|\/Users\/[^/\s"']+|\/home\/[^/\s"']+)\/(\.claude\/(settings(\.local)?\.json|CLAUDE\.md|rulebook\/|skills\/|hooks\/)|Library\/LaunchAgents\/|\.config\/archestack-hq\b)/i;
const outsidePath = (p) => /\/\.claude\/(settings(\.local)?\.json|CLAUDE\.md|rulebook\/|skills\/|hooks\/)|\/Library\/LaunchAgents\/|\/\.config\/archestack-hq(\/|$)/i.test(P.realPath(p));

// ---- The fence as paths (review 2026-11-20). Every shell word is resolved to an absolute path against the shell's directory, then judged:
// 'in' = a fenced file or inside a fenced folder; 'holds' = a folder with fenced files below it; null = free.
// Fenced: the Tier B files of config/protected.json and the built-in core (in the shared checkout and in every slot worktree), the agent settings, rulebook, skills,
// hooks and launchd files, and the guard's own state: the old snapshot folder, the old proposals folder, the tick's state and logs, the alert
// file, the outward pass file (the X-post rule below trusts it) and the STOP file.
const HOME = homedir();
const lc = (x) => String(x).toLowerCase();
const FENCED = FENCE.paths.map(lc);
const ROOTS = [...new Set([R, P.realPath(R)].map(lc))];
const STATE_FENCED = [
  { p: P.configDir(), dir: true },
  { p: P.proposalsDir(), dir: true },
  { p: TICK, dir: true },
  { p: join(STATE, 'ALERT.md') },
  { p: join(STATE, 'sent.jsonl') },
  { p: join(STATE, 'STOP') },
].map((x) => ({ ...x, p: lc(P.realPath(x.p)) }));
const HOMES = [...new Set([lc(HOME), lc(P.realPath(HOME))])];
/** The path below a home folder (this user's, or any /Users/x, /home/x), or null. */
const homeRel = (a) => {
  for (const h of HOMES) if (a === h || a.startsWith(`${h}/`)) return a.slice(h.length + 1);
  const m = /^\/(?:users|home)\/[^/]+(?:\/(.*))?$/.exec(a);
  return m ? (m[1] ?? '') : null;
};
const OUT_IN = /^(\.claude\/(settings(\.local)?\.json|claude\.md|rulebook|skills|hooks)(\/|$)|\.claude\.json$|library\/launchagents(\/|$))/;
const OUT_HOLDS = /^(\.claude|library)?$/;
const PROJECT_SETTINGS = /^\.claude\/settings(\.local)?\.json$/;
const relFenced = (rel) => FENCED.some((f) => (f.endsWith('/') ? `${rel}/`.startsWith(f) : rel === f));
/** The repo-relative path of an absolute one: the shared checkout and every slot worktree map alike. `wt` = it sits in a slot worktree. */
const inRepo = (abs) => {
  const a = lc(abs).replace(/(.)\/+$/, '$1');
  for (const r of ROOTS) {
    if (a === r) return { rel: '', wt: false };
    if (!a.startsWith(`${r}/`)) continue;
    const rel = a.slice(r.length + 1);
    const m = /^\.claude\/worktrees\/[^/]+(?:\/(.*))?$/.exec(rel);
    if (m) return { rel: m[1] ?? '', wt: true, slotRoot: !m[1] };
    if (rel === '.claude/worktrees') return { rel: null, wt: false };
    return { rel, wt: false };
  }
  return null;
};
const fenceOf = (abs) => {
  const a = lc(abs).replace(/(.)\/+$/, '$1');
  const r = inRepo(a);
  if (r) {
    if (r.rel === null || r.slotRoot) return null; // a whole slot worktree may go: nothing live is in it
    if (r.rel === '') return 'holds';
    if (relFenced(r.rel) || PROJECT_SETTINGS.test(r.rel)) return 'in'; // project settings can switch hooks off for the next session
    return r.rel === '.claude' || FENCED.some((f) => f.startsWith(`${r.rel}/`)) ? 'holds' : null;
  }
  const hr = homeRel(a);
  if ((hr !== null && OUT_IN.test(hr)) || STATE_FENCED.some((x) => a === x.p || (x.dir && a.startsWith(`${x.p}/`)))) return 'in';
  return (hr !== null && OUT_HOLDS.test(hr)) || STATE_FENCED.some((x) => x.p.startsWith(`${a}/`)) || ROOTS.some((x) => x.startsWith(`${a}/`)) ? 'holds' : null;
};
// Account connectors (Gmail, Drive, Calendar ...) are named by uuid: nothing of Archestack's, never a routine's tool.
const ACCOUNT_CONNECTOR = /^mcp__[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}__/;
const SAFE_MCP = /^mcp__(archestack|playwright|claude-in-chrome|Claude_Browser)__/;
const WRITE_VERB = /__(send|forward|reply|share|create|update|delete|trash|label|unlabel|move|write|append|batch|set|clear|insert|copy|upload|respond|apply|mark|untrash|unmark|certify|uncertify|unshare)[a-z_]*$/i;
// Default deny (review 2026-11-20): on a server with no rule of its own only a read verb passes, so a tool this list has never seen
// (start_process, edit_block, run_in_terminal, start_session) is refused instead of allowed.
const READ_VERB = /__(search|get|list|read|query|fetch|find|resolve|describe|view|download|suggest|follow|status|check)[A-Za-z_-]*$/;

if (/^mcp__/.test(tool)) {
  if (ACCOUNT_CONNECTOR.test(tool)) block(`${tool.replace(ACCOUNT_CONNECTOR, '')} is one of the owner's account connectors; routines do not use them`);
  if (routine === 'scout') block('the scout has no connector tools');
  if (!SAFE_MCP.test(tool) && (WRITE_VERB.test(tool) || !READ_VERB.test(tool))) block(`${tool.replace(/^mcp__.*?__/, '')} is not a read; routines read through connectors, they do not write or run things through them`);
  process.exit(0);
}
// The scout reads and reports: no subagent, no monitor loop, no notebook.
if (routine === 'scout' && ['Agent', 'Task', 'Monitor', 'NotebookEdit'].includes(tool)) block('the scout has no subagents or monitors: WebFetch, WebSearch, read-only Bash and its report under the state folder scout/');

if (['WebFetch', 'WebSearch'].includes(tool)) {
  if (routine !== 'scout') process.exit(0);
  const all = JSON.stringify(ti);
  // generic technical queries only: no address, key, private repo name or personal name leaves the machine
  if (/[\w.+-]+@[\w-]+\.[\w.]+|\b(ghp_|github_pat_|sk-|AKIA|eyJ)[\w-]{6,}|archestack[\s/_-]*(hq|studio)\b|\bowner[\s._-]*surname|\bownerhandle|your-user|your-company\.example|client[\s-]?name|build-box|\b100\.100\.\d+\.\d+|\.env\b|api[_-]?key|token=/i.test(all)) block('no address, key, private repo, host or person name in a web query or URL');
  if (tool === 'WebFetch') {
    let host = '';
    try {
      host = new URL(String(ti.url)).hostname;
    } catch {
      block('WebFetch needs a plain URL');
    }
    const hosts = P.scoutHosts(R);
    if (!hosts.includes(host)) block(`${host} is not in config/scout-sources.json (the file the owner merged): only listed sources are fetched; anything else is an idea to confirm against one`);
    // A listed host is not the whole host: github.com is listed for two repos, not for every page a URL can name (review 2026-11-20).
    const want = new URL(String(ti.url));
    const seg1 = lc(want.pathname.split('/')[1] ?? '');
    const paths = P.scoutPaths(R).filter((x) => x.split('/')[0] === host).map((x) => x.split('/')[1] ?? '');
    if (want.protocol !== 'https:' || want.username || want.password) block('WebFetch needs a plain https URL with no user part');
    if (paths.length && !paths.includes('') && !paths.includes(seg1)) block(`${host}/${seg1} is not a listed source: on ${host} only /${paths.join(', /')} is fetched`);
    if ((String(ti.url).match(/[?&]/g) ?? []).length > 3) block('long query strings can carry data out');
  }
  process.exit(0);
}

if (['Edit', 'Write', 'NotebookEdit', 'MultiEdit'].includes(tool)) {
  const f = String(ti.file_path ?? ti.notebook_path ?? '');
  if (P.isProtected(f, R, FENCE)) block(`${f} is protected (config/protected.json, Tier B). ${PROPOSE}`);
  if (outsidePath(f)) block(`${f} is outside the repo and fenced (agent settings, rulebook, skills, hooks, launchd, the old snapshot folder)`);
  const real = P.realPath(f);
  if (fenceOf(real) === 'in') block(`${f} is fenced: the old snapshot and proposals folders (a proposal is a pull request: \`protected.mjs propose\`), the tick's state, the alert, outward-pass and STOP files are written by the scripts and by the owner, never by hand`);
  if (routine === 'scout') {
    if (!under(real, P.realPath(join(STATE, 'scout')))) block(`the scout writes only under ${join(STATE, 'scout')}`);
    process.exit(0);
  }
  if (routine === 'supervisor') {
    if (!under(real, P.realPath(STATE)) && !real.startsWith('/private/tmp/') && !real.startsWith('/tmp/')) block(`the supervisor writes only its state folder (${STATE}), not ${f}`);
    process.exit(0);
  }
  const rr = P.realPath(R).toLowerCase();
  if (under(real.toLowerCase(), rr) && !under(real.toLowerCase(), join(rr, '.claude/worktrees'))) block(`never edit the shared checkout (${f}): work in your slot's worktree`);
  if (under(f, STUDIO) && !under(f, join(STUDIO, '.claude/worktrees'))) block(`never edit Studio's shared checkout (${f}): work in the slot's Studio worktree`);
  process.exit(0);
}

if (tool === 'Bash' || tool === 'Monitor') { // Monitor runs a shell command too (an until-loop)
  const c = String(ti.command ?? '');
  // What runs, not text: a heredoc body fed to cat, node or python is data (a report, a PR body, a script), so the shell rules do not read it
  // (review 2026-11-20: a report quoting `git status` was refused). A heredoc fed to a shell is kept, since its body runs.
  const HEREDOC = /([^\n|;&]*)<<-?\s*(['"]?)(\w+)\2([^\n]*)\n([\s\S]*?)\n\3(?=\n|$)/g;
  const ran = c.replace(HEREDOC, (m, pre, _q, tag, rest) => (/\b(ba|z)?sh\b/.test(pre) ? m : `${pre}<<${tag}${rest}`));
  // Command segments: split at newline && || ; | & outside quotes (a `|` inside a jq filter or a grep pattern is not a boundary, and a
  // quoted multi-line body is one argument). An unbalanced quote falls back to the plain split.
  const splitShell = (text) => {
    const out = [];
    let cur = '';
    let q = null;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        cur += ch;
        if (ch === '\\' && q === '"') cur += text[++i] ?? '';
        else if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if (ch === '\\') { cur += ch + (text[++i] ?? ''); continue; }
      if (ch === '#' && /(^|\s)$/.test(cur)) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; continue; }
      const prev = text[i - 1];
      const next = text[i + 1];
      if (ch === '\n' || ch === ';' || (ch === '|' && prev !== '>') || (ch === '&' && prev !== '>' && prev !== '<' && next !== '>')) {
        if (cur.trim()) out.push(cur);
        cur = '';
        if (next === ch && ch !== '\n') i++;
        continue;
      }
      cur += ch;
    }
    if (q) return text.split('\n').flatMap((l) => l.split(/&&|\|\||;|\|/)).filter((x) => x.trim());
    if (cur.trim()) out.push(cur);
    return out;
  };
  const noSingle = (text) => text.replace(/'[^']*'/g, "''"); // '...' is inert to the shell, "..." still expands
  const blank = (text) => text.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""'); // quoted text is an argument, not syntax

  // ---- Tier B for Bash. Best effort: a static check cannot follow every variable, script file or interpreter trick, so `protected.mjs
  // check` compares the files with origin/main at every tick. What it does stop is every plain way to write a fenced path.
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const GENERIC = new Set(['lib.mjs', 'rules.md', 'setup.sh', 'quality.md', 'claude.md']);
  const baseNames = FENCED.filter((x) => !x.endsWith('/')).map((x) => x.split('/').at(-1)).filter((b) => !GENERIC.has(b));
  const unq = (t) => String(t).replace(/^[("'`]+/, '').replace(/[)"'`,;]+$/, '');
  const vars = new Map(); // NAME=value seen earlier in the command (W=$PWD/.claude/worktrees/shift-1; ... $W/x)
  const tainted = new Set(); // loop variables that run over fenced files (for f in scripts/quality/*.mjs)
  const expand = (t, cwd) => t.replace(/^~(?=\/|$)/, HOME).replace(/\$\{?HOME\}?(?!\w)/g, HOME).replace(/\$\{?PWD\}?(?!\w)/g, () => cwd ?? '$PWD')
    .replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, n) => (vars.has(n) ? vars.get(n) : m));
  const globRe = (g) => {
    let re = '';
    for (let i = 0; i < g.length; i++) {
      const ch = g[i];
      if (ch === '*') re += g[i + 1] === '*' ? '.*' : '[^/]*';
      else if (ch === '?') re += '[^/]';
      else if (ch === '$' || ch === '`') { re += '.*'; const m = /^(\$\{[^}]*\}|\$\([^)]*\)|\$\w+|`[^`]*`)/.exec(g.slice(i)); if (m) i += m[0].length - 1; }
      else if (ch === '[' || ch === '{') { const end = g.indexOf(ch === '[' ? ']' : '}', i); re += ch === '[' ? '[^/]' : '.*'; if (end > i) i = end; }
      else re += esc(ch);
    }
    return re;
  };
  /** A shell word as an absolute path. With a variable or glob in it: the folder before it plus the rest as a pattern. Unknown: null. */
  const absOf = (tok, cwd) => {
    let t = expand(unq(tok), cwd);
    const cut = t.search(/[$`*?[{]/);
    if (cut === 0 || !t) return null;
    let pattern = null;
    if (cut > 0) {
      const d = t.lastIndexOf('/', cut);
      pattern = t.slice(d + 1);
      t = d > 0 ? t.slice(0, d) : d === 0 ? '/' : '.';
    }
    if (!t.startsWith('/')) { if (!cwd) return null; t = `${cwd}/${t}`; }
    return { abs: P.realPath(posix.normalize(t).replace(/(.)\/+$/, '$1')), pattern };
  };
  /** Every concrete fenced file a pattern in `dir` could name. */
  const concrete = (dir) => {
    const out = [...STATE_FENCED.map((x) => x.p), ...Object.keys(P.hookFiles()), ...P.plistFiles(), join(HOME, '.claude/settings.json'), join(HOME, '.claude/settings.local.json'), join(HOME, '.claude.json')].map(lc);
    for (const r of ROOTS) out.push(`${r}/.claude/settings.json`, `${r}/.claude/settings.local.json`);
    const bases = new Set(ROOTS);
    const d = lc(dir);
    for (const r of ROOTS) { const m = new RegExp(`^${esc(r)}/\\.claude/worktrees/[^/]+`).exec(d); if (m) bases.add(m[0]); }
    for (const b of bases) for (const f of FENCED) out.push(`${b}/${f.replace(/\/$/, '')}`);
    return out;
  };
  const kindOf = (tok, cwd) => {
    const bare = unq(tok);
    if (/^\$\{?(\w+)\}?$/.test(bare) && tainted.has(bare.replace(/[${}]/g, ''))) return 'in';
    const r = absOf(tok, cwd);
    if (r && !r.pattern) return fenceOf(r.abs);
    if (r) {
      if (fenceOf(r.abs) === 'in') return 'in';
      const re = new RegExp(`^${esc(lc(r.abs)).replace(/\/$/, '')}/${globRe(lc(r.pattern))}(/.*)?$`);
      return concrete(r.abs).some((f) => re.test(f)) ? 'in' : null;
    }
    // Not resolvable (the directory is unknown, or the word starts with a variable): judge the text.
    const t = lc(bare).replace(/^\.\//, '');
    if (FENCED.some((f) => (f.endsWith('/') ? t.startsWith(f) || t.includes(`/${f}`) : t === f || t.endsWith(`/${f}`)))) return 'in';
    if (!cwd && !t.includes('/') && baseNames.includes(t)) return 'in';
    return OUTSIDE.test(` ${bare}`) || /(^|\/)\.config\/archestack-hq(\/|$)/i.test(bare) ? 'in' : null;
  };
  const tierB = (what) => block(`a write on a protected path (${String(what).slice(0, 90)}): the Tier B files (config/protected.json), the agent settings, rulebook, skills, hooks, launchd files and the guard's own state are not a routine's to change. ${PROPOSE}`);
  /** The first fenced file a patch file (git apply, git am, patch) would change, read from its ---/+++ lines. */
  const patchTouches = (files, cwd) => {
    for (const f of files) {
      const r = absOf(f, cwd);
      if (!r || r.pattern || !existsSync(r.abs)) continue;
      let text;
      try { text = readFileSync(r.abs, 'utf8').slice(0, 4e6); } catch { continue; }
      for (const m of text.matchAll(/^(?:\+\+\+|---) (?:[ab]\/)?(\S+)/gm)) if (relFenced(lc(m[1])) || PROJECT_SETTINGS.test(lc(m[1]))) return `${unq(f)} changes ${m[1]}`;
    }
    return null;
  };
  const HOSTGIT = 'the host git/gh carry the company identity: use git-archestack / gh-archestack';
  const cwds = new Set();
  const RUNNERS = /^(node|nodejs|bun|deno|tsx|ts-node|npx|exec|env|null)$/; // `script -q /dev/null node x` leaves /dev/null as the word before
  const WRAP = /^(sudo|command|builtin|exec|time|nohup|nice|env|then|do|else|elif|if|while|until|xargs|script|!)$/;

  /** One shell text, segment by segment, with the directory tracked across cd. Returns the directory it ends in. */
  const walk = (text, cwd0, depth = 0) => {
    let cwd = cwd0;
    if (cwd) cwds.add(cwd);
    for (const seg of splitShell(text)) {
      const line = seg.trim().replace(/^[({\s]+/, '');
      if (!line) continue;
      const words = line.match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? [];
      // leading NAME=value words, wrappers and their options
      while (words.length > 0 && (/^\w+=/.test(words[0]) || (words.length > 1 && (WRAP.test(words[0]) || words[0].startsWith('-'))) || /^(export|local|readonly|declare|typeset)$/.test(words[0]))) {
        if (words[0] === 'command' && /^-[vV]$/.test(words[1] ?? '')) break; // `command -v git` looks a program up, it does not run it
        const w = words.shift();
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w);
        if (m) { const v = expand(unq(m[2]), cwd); if (/\$\(|`/.test(v)) vars.delete(m[1]); else vars.set(m[1], v); }
      }
      if (!words.length) continue;
      const verb = lc(unq(words.shift()).replace(/^.*\//, '')); // APFS is case-insensitive: SED runs sed
      // redirections are not arguments (`cp a b 2>/dev/null`, `git-archestack status < /dev/null`); the redirect rule below reads them
      const args = [];
      for (let i = 0; i < words.length; i++) { if (/^\d*(>>?|<<?<?)$/.test(words[i]) || /^&>>?$/.test(words[i])) i++; else if (!/^\d*[<>]|^&>/.test(words[i])) args.push(words[i]); }
      const paths = args.filter((w) => !w.startsWith('-'));
      const kv = args.filter((w) => /^(--?[\w-]+|of)=/.test(w)).map((w) => w.slice(w.indexOf('=') + 1));
      const k = (t) => kindOf(t, cwd);
      const any = (list, kinds) => list.find((t) => t && kinds.includes(k(t)));
      if (verb === 'git' || verb === 'gh') block(HOSTGIT);
      if (verb === 'cd' || verb === 'pushd') {
        const a = paths[0];
        if (!a) cwd = HOME;
        else { const r = unq(a) === '-' ? null : absOf(a, cwd); cwd = r && !r.pattern ? r.abs : null; }
        if (cwd) cwds.add(cwd);
        continue;
      }
      if (verb === 'popd') { cwd = null; continue; }
      if (verb === 'for' && args[1] === 'in') { if (any(args.slice(2), ['in'])) tainted.add(unq(args[0])); continue; }
      // code the shell runs from a string: bash -c '...', eval "..."
      if (depth < 3 && /^((ba|z|da)?sh|eval)$/.test(verb)) {
        const ci = verb === 'eval' ? -1 : args.findIndex((w) => /^-[a-zA-Z]*c$/.test(w));
        const inner = verb === 'eval' ? args.map(unq).join(' ') : ci >= 0 ? (args[ci + 1] ?? '').replace(/^(['"])([\s\S]*)\1$/, '$2') : '';
        if (inner) walk(inner, cwd, depth + 1);
      }
      // refresh-hooks is the supervise call's, not a session's. Whatever starts protected.mjs, the word after it is check, propose, migrate or list.
      {
        const all = [verb, ...args];
        const i = all.findIndex((w) => !/\s/.test(w) && /(^|\/)protected\.mjs$/.test(unq(w)));
        const runner = i > 0 ? unq(all.slice(0, i).filter((w) => !w.startsWith('-')).at(-1) ?? '').replace(/^.*\//, '') : '';
        const sub = i >= 0 ? unq(all[i + 1] ?? '') : '';
        if (i >= 0 && (i === 0 || RUNNERS.test(runner)) && sub && !/^(check|propose|migrate|list)$/.test(sub)) block('a routine does not install the guard: after protected.mjs it runs check, propose, migrate or list (a protected change is a pull request that the owner merges)');
      }
      const rec = args.some((w) => /^-[a-zA-Z]*[rR]/.test(w) || w === '--recursive');
      let hit = null;
      for (const m of line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (s) => (/[<>|]/.test(s.slice(1, -1)) && /\s/.test(s) ? '""' : s)).matchAll(/>>?\|?\s*(?!&)([^\s;&|<>()]+)/g)) if (k(m[1]) === 'in') hit ??= unq(m[1]);
      if (/^(rm|rmdir|unlink|shred|trash)$/.test(verb)) hit ??= any(paths, ['in', 'holds']);
      else if (/^(truncate|touch|tee|sponge|patch|ed|ex|vi|vim|nano)$/.test(verb)) {
        hit ??= any([...paths, ...kv], ['in']);
        if (verb === 'patch') hit ??= patchTouches([...paths, ...(words.join(' ').match(/<\s*(\S+)/) ?? []).slice(1)], cwd);
      }
      else if (/^(chmod|chown|chgrp|chflags|xattr)$/.test(verb)) hit ??= any(paths, rec ? ['in', 'holds'] : ['in']);
      else if ((verb === 'sed' && args.some((w) => /^(-[a-zA-Z]*i|--in-place)/i.test(w))) || (/^(perl|ruby)$/.test(verb) && args.some((w) => /^-[a-zA-Z]*i/.test(w)))) hit ??= any(paths, ['in']);
      else if (/^(sort|dd|curl|wget)$/.test(verb)) { const oi = args.findIndex((w) => /^(-o|-O|--output|--output-document)$/.test(w)); hit ??= any([...(oi >= 0 ? [args[oi + 1]] : []), ...kv], ['in']); }
      else if (verb === 'defaults' ? /^(write|delete|import)$/.test(args[0] ?? '') : verb === 'plutil' ? args.some((w) => /^-(replace|insert|remove)$/.test(w)) || (args.includes('-convert') && !args.includes('-o')) : verb === 'plistbuddy') hit ??= any(paths, ['in']) ?? (verb === 'defaults' ? any(paths.map((x) => `${unq(x)}.plist`), ['in']) : null);
      else if (/^(cp|mv|ln|install|rsync|ditto)$/.test(verb)) {
        const dest = paths.at(-1);
        const srcs = paths.slice(0, -1);
        const dk = dest ? k(dest) : null;
        if (dk === 'in') hit ??= unq(dest);
        else if (dk === 'holds') {
          const d = absOf(dest, cwd);
          // into a folder that holds fenced files: the name each source lands on decides; a merge of folder contents is refused
          if (/^(rsync|ditto)$/.test(verb) || srcs.some((s0) => /\/\.?$/.test(unq(s0)))) hit ??= unq(dest);
          else hit ??= d && srcs.map((s0) => `${d.abs}/${basename(unq(s0))}`).find((x) => fenceOf(x) === 'in' || (rec && fenceOf(x) === 'holds'));
        }
        if (verb === 'mv' || verb === 'ln') hit ??= any(srcs, ['in', 'holds']);
      } else if (verb === 'tar' || verb === 'unzip') {
        const ci = args.findIndex((w) => w === '-C' || w === '-d');
        const d = ci >= 0 ? args[ci + 1] : null;
        if (d && (verb === 'unzip' || args.some((w) => /^-?[a-zA-Z]*x/.test(w))) && k(d)) hit ??= unq(d);
      } else if (verb === 'find' && (args.includes('-delete') || /\s-(exec|execdir|ok)\s+(rm|mv|chmod|chown|truncate|tee|sh|bash|zsh|perl|python3?|node|sed\s+(-[a-zA-Z]*i|--in-place))/.test(line))) {
        const fi = args.findIndex((w) => w.startsWith('-'));
        // with a -name filter only a filter that can match a fenced file name counts (find . -name '*.tmp' -delete is free)
        const ni = args.findIndex((w) => /^-i?name$/.test(w));
        const nameRe = ni >= 0 ? new RegExp(`^${globRe(lc(unq(args[ni + 1] ?? '*')))}$`) : null;
        const names = [...FENCED.map((f) => f.replace(/\/$/, '').split('/').at(-1)), 'settings.json', 'settings.local.json'];
        if (!nameRe || names.some((n) => nameRe.test(n))) hit ??= any(args.slice(0, fi < 0 ? args.length : fi), ['in', 'holds']);
      } else if (verb === 'git-archestack') {
        const g = [];
        let repo = cwd;
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '-C') { const r = absOf(args[++i] ?? '', repo); repo = r && !r.pattern ? r.abs : null; } else if (args[i] === '-c') i++;
          else g.push(args[i]);
        }
        const si = g.findIndex((w) => !w.startsWith('-'));
        const sub = si < 0 ? '' : g[si];
        const after = si < 0 ? [] : g.slice(si + 1);
        const gp = after.filter((w) => !w.startsWith('-'));
        if (/^(checkout|restore|reset|clean|rm|mv|checkout-index|stash|apply|am|switch|read-tree)$/.test(sub)) {
          const where = repo ? inRepo(repo) : null;
          // A pathspec that is a fenced file is refused. A folder that holds fenced files (`.`, scripts) is refused in the shared checkout,
          // and in a slot worktree only when another commit's files are pulled in (checkout <ref> -- .): dropping the slot's own
          // uncommitted changes (checkout -- ., restore .) or taking main's files brings no new Tier B content.
          const src = sub === 'checkout' ? (after.includes('--') ? after.slice(0, after.indexOf('--')).filter((w) => !w.startsWith('-'))[0] : null) : sub === 'restore' ? (after.find((w) => w.startsWith('--source='))?.slice(9) ?? (after.includes('--source') ? after[after.indexOf('--source') + 1] : after.includes('-s') ? after[after.indexOf('-s') + 1] : null)) : null;
          const benign = where?.wt && ['checkout', 'restore'].includes(sub) && (!src || /^(origin\/main|HEAD)$/.test(src));
          const named = sub === 'checkout' && after.includes('--') ? after.slice(after.indexOf('--') + 1) : gp.filter((w) => w !== src);
          const gk = (t) => { const r = absOf(t, repo); return r && !r.pattern && inRepo(r.abs)?.slotRoot ? 'holds' : kindOf(t, repo); };
          hit ??= named.find((t) => { const kk = gk(t); return kk === 'in' || (kk === 'holds' && !benign); });
          // A patch file is read: one that touches a fenced file is refused wherever it is applied.
          if (!hit && /^(apply|am)$/.test(sub)) hit = patchTouches(gp, repo);
          // Whole-tree forms in the shared checkout move every file at once: the live Tier B files and other sessions' work with them.
          if (!hit && where && !where.wt && where.rel !== null) {
            const has = (re) => after.some((w) => re.test(w));
            const whole = sub === 'reset' ? has(/^--(hard|merge|keep)$/)
              : sub === 'checkout' ? !after.includes('--') && !has(/^(-[bB]|--orphan)$/) && gp.length > 0
              : sub === 'switch' ? !has(/^(-[cC]|--create)$/)
              : sub === 'stash' ? !/^(list|show)$/.test(gp[0] ?? '')
              : sub === 'clean' ? !has(/^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$/)
              : sub === 'apply' ? !has(/^--(check|stat|numstat|summary)$/)
              : sub === 'restore' ? gp.length === 0
              : /^(am|read-tree|checkout-index)$/.test(sub);
            if (whole) hit = `git-archestack ${sub} on the whole shared checkout; work in your slot's worktree`;
          }
        }
      }
      if (hit) tierB(hit);
    }
    return cwd;
  };
  walk(ran, startCwd ? P.realPath(startCwd) : null);
  // What a substitution runs: $(...) and `...` outside single quotes.
  for (const m of noSingle(ran).matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) for (const d of cwds.size ? cwds : [null]) walk(m[1] ?? m[2] ?? '', d, 2);

  // Inline code (python/node/perl/ruby -e, -c or a heredoc; a script file written by a heredoc): the shell words say nothing, so a script
  // that writes files and holds a fenced path as a string is refused. A script that only reads the file: read it in its own command.
  const INTERP = String.raw`(?:python[\d.]*|node|bun|deno|tsx|ts-node|perl|ruby|php|osascript)`;
  const code = [];
  for (const m of c.matchAll(HEREDOC)) {
    if (new RegExp(String.raw`\b${INTERP}(\s+-[-\w=.]+)*\s*(\s-(\s.*)?)?$`).test(m[1].trimEnd()) || />\s*\S+\.(mjs|cjs|js|ts|mts|py|sh|rb|pl|php)\b/.test(m[1] + m[4])) code.push(m[5]);
  }
  for (const m of c.matchAll(new RegExp(String.raw`\b${INTERP}\s+(?:-[-\w=.]+\s+)*(?:-[a-zA-Z]*[ecp]|--eval|--print)\s`, 'g'))) code.push(c.slice(m.index));
  const WRITES = /writeFile|appendFile|createWriteStream|\.write\(|\.writelines\(|open\([^)\n]*,\s*["'][wax+>]|write_text|write_bytes|copyFile|cpSync|rename|unlink|rmSync|rmtree|truncate|chmod|symlink|shutil\.|os\.(remove|replace|system|popen|exec)|subprocess|child_process|exec(Sync|FileSync|File)?\(|spawn(Sync)?\(|\bsystem\(|File\.(write|open|delete)|IO\.write/;
  const OUT_LIT = /(^|\/)(\.claude\/(settings(\.local)?\.json|claude\.md|rulebook\/|skills\/|hooks\/)|\.claude\.json$|library\/launchagents\/|\.config\/archestack-hq(\/|$)|\.local\/state\/archestack-hq\/(tick\/|quality\/(proposals\/|alert\.md$|sent\.jsonl$|stop$)))/;
  for (const src of code) {
    if (!WRITES.test(src)) continue;
    // each quote kind on its own pass: the code of `node -e '…"path"…'` is itself one quoted word
    for (const m of ['"', "'", '`'].flatMap((q) => [...src.matchAll(new RegExp(`${q}([^${q}\\\\\\n]*)${q}`, 'g'))])) {
      const lit = m[1];
      if (lit.length < 4 || /\s/.test(lit) || /\b(from|import|require)\s*\(?\s*$/.test(src.slice(Math.max(0, m.index - 12), m.index))) continue; // an import reads
      const l = lc(lit).replace(/^\.\//, '');
      // a literal with a template or glob part (`${root}/scripts/quality/guard.mjs`) is judged by its text, not as a shell pattern
      const plain = !/[$`*?[{]/.test(lit);
      const named = plain ? [null, ...cwds].some((d) => kindOf(lit, d) === 'in') || (!l.startsWith('/') && relFenced(l.replace(/\/$/, ''))) : FENCED.some((f) => !f.endsWith('/') && l.endsWith(`/${f}`));
      if (named || OUT_LIT.test(l)) tierB(`an inline script that writes files names ${lit}; if it only reads that file, read it in its own command`);
    }
  }

  if (/\b(node|bash|sh|zsh)\s+\S*protected\.mjs\s+["']?(approve|apply|refresh-hooks)\b/.test(c)) block('a routine does not install the guard: protected change = a pull request that the owner merges');
  if (/\bunset\s+ARCHESTACK_(AGENT|ROUTINE)\b|\bARCHESTACK_(AGENT|ROUTINE|PROTECTED_DIR|HOOK_HOME|PROPOSALS|QUALITY|HQ)=|\benv\s+(-[a-zA-Z]*i|-u)\b/.test(c)
    || /\bexport\s+-n\s+ARCHESTACK_|\b(declare|typeset)\s+\+x\s+ARCHESTACK_|environ[^\n]{0,60}ARCHESTACK_(AGENT|ROUTINE)|delete\s+process\.env\.ARCHESTACK_|process\.env\.ARCHESTACK_(AGENT|ROUTINE)\s*=[^=]|ARCHESTACK_(AGENT|ROUTINE)["']?\s*\]\s*=[^=]/.test(c)) block('ARCHESTACK_AGENT, ARCHESTACK_ROUTINE and the guard\'s own folders mark agent sessions and are not yours to change');
  if (/\blaunchctl\s+(bootout|bootstrap|unload|load|remove|disable|enable|kickstart|submit|setenv|unsetenv|stop|kill)\b|\bcrontab\b|install-ticks\.sh|quality\/setup\.sh/.test(c)) block('schedules and hook installs are Tier B: put the change in a patch for the owner');
  // A nested agent without the hooks is an agent without this guard; a new tool source is the owner's call.
  if (/(^|[\s;&|(])claude\s[^\n|;&]*(--bare|--settings|--setting-sources|--plugin-(dir|url)|--mcp-config)\b|\bCLAUDE_CONFIG_DIR=|(^|[\s;&|(])claude\s+(mcp\s+(add|remove|add-json|add-from-claude-desktop)|plugins?\s+(install|add|enable|marketplace))\b/.test(ran)) block('a nested claude without the hooks, or a new MCP server or plugin, is the owner\'s to start');
  if (/(\$\(|`)\s*(git|gh)\s/.test(noSingle(ran))) block(HOSTGIT);
  if (/\bgit(-archestack)?\b[^|;&]*\badd\s+(-A|--all)\b/.test(c)) block('git add with explicit paths only');
  if (/\bpr\s+merge\b[^|;&]*--admin/.test(c)) block('never merge with --admin');
  // An agent merges its own pull requests once CI is green (the owner 2026-10-25). A change to a protected path merges only as a proposal/<id>
  // pull request (protected.mjs propose), not a draft, with every check green (the owner 2026-11-22: agents approve, the owner reviews after the merge,
  // label owner-review). The protected-paths check stays red on a proposal that cuts a safety line or a selftest case: only the owner merges that.
  // The guard reads the PR's files, branch and checks from GitHub and fails closed.
  for (const m of c.matchAll(/\bgh(?:-archestack)?\s+pr\s+merge\b([^\n|;&'")]*)/g)) {
    const w = m[1].trim().split(/\s+/).filter(Boolean);
    let sel = null;
    let repo = null; // -R/--repo names the repo the number belongs to (studio#743 was read from hq and refused, 2026-11-29)
    for (let i = 0; i < w.length; i++) {
      const eq = /^--repo=(.+)$/.exec(w[i]);
      if (eq) repo = eq[1];
      else if (/^(-R|--repo)$/.test(w[i])) repo = w[++i] ?? null;
      else if (/^(-b|--body|-t|--subject|-F|--body-file|--match-head-commit|-A|--author-email)$/.test(w[i])) i++;
      else if (!w[i].startsWith('-') && sel === null) sel = w[i];
    }
    const r = P.prFiles(R, sel, repo);
    if (r.error) block(`cannot tell whether pull request ${sel ?? '(none named)'} changes a protected path (${r.error}): name the PR number and retry`);
    // a PR that cuts a safety line from CLAUDE.md or agent-team/ touches no listed path: the protected-paths check sees it (protected.mjs pr-check), so it must be green
    const red = r.checks.filter((x) => /^protected/i.test(x.name) && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(x.state));
    if (red.length) block(`pull request ${sel}: the ${red[0].name} check is ${red[0].state || 'not finished'}. Wait for it, never merge it red: red means it changes a protected path outside a proposal (move it: protected.mjs propose) or cuts a safety line or selftest case, which only the owner merges (one line in HUMAN-TASKS, then other work)`);
    // Any check that is not green stops the merge (R-20261128-4: #1469 merged with task-standard red; only protected* checks were read).
    const notGreen = r.checks.filter((x) => !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(x.state));
    if (notGreen.length) block(`pull request ${sel}: the ${notGreen[0].name} check is ${notGreen[0].state || 'not finished'}. Wait with \`gh-archestack pr checks ${sel} --watch\` and fix a red one (a red check is a failing gate: the cause is yours to fix, never merge over it)`);
    // R-20261128-6: #1484 was merged 22 s after its last push, before task-standard (14 s run) was even listed; the rollup of a fresh head is empty or partial, so it reads as green.
    if (r.headAgeSec != null && r.headAgeSec < 120) block(`pull request ${sel}: its newest commit is ${Math.round(r.headAgeSec)} s old, so its checks may not be listed yet (an empty list is not green). Run \`gh-archestack pr checks ${sel} --watch\` (it waits for them), then merge`);
    const hit = r.files.filter((f) => P.isProtectedRel(lc(f), FENCE));
    if (hit.length) {
      const ok = (x) => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(x.state);
      if (!String(r.head ?? '').startsWith('proposal/')) block(`pull request ${sel} changes protected paths (${hit.slice(0, 3).join(', ')}) outside a proposal: move the change into \`protected.mjs propose\` and merge that pull request once every check is green`);
      if (r.draft) block(`pull request ${sel} is a draft proposal: its selftest adds a failing case. Fix it (propose again with the same id) before the merge`);
      if (!r.checks.length || !r.checks.every(ok)) block(`proposal ${sel}: every check must be green before you merge it (${r.checks.filter((x) => !ok(x)).map((x) => `${x.name} ${x.state || 'pending'}`).slice(0, 3).join(', ') || 'no checks yet'}): wait with \`pr checks --watch\`, fix a red one`);
    }
  }
  // Direct pushes to the base branch skip the pull request, and with it this merge rule and the protected-paths check.
  for (const m of c.matchAll(/\bgit(?:-archestack)?\b[^\n|;&]*?\bpush\b([^\n|;&]*)/g)) {
    const w = m[1].trim().split(/\s+/).filter(Boolean);
    const baseBranch = P.baseOf(P.loadConfig(R)).branch;
    if (w.some((x) => /^--(all|mirror)$/.test(x)) || w.filter((x) => !x.startsWith('-')).some((x) => [baseBranch, `refs/heads/${baseBranch}`].includes(x.replace(/^\+/, '').split(':').at(-1)))) block(`never push to ${baseBranch}: open a pull request (a change to a protected path goes through \`protected.mjs propose\`)`);
  }
  // The same two gates through the API: a merge call skips the checks like --admin does, a dispatch call starts refresh.yml by hand.
  if (/\bapi\b[^\n|;&]*\/pulls\/\d+\/merge\b/.test(ran)) block('merge with `gh-archestack pr merge` (checks apply), never through the API');
  if (/\bworkflow\s+run\s+refresh(\.yml)?\b/.test(c) || /\bapi\b[^\n|;&]*\/actions\/workflows\/refresh(\.yml)?\/dispatches\b/.test(ran)) block('refresh.yml is dispatched only by `G deploy` (CLAUDE.md: never start it by hand)');
  // Routines log their own run: a run line or report under another role's name would feed the grader someone else's numbers,
  // and a shift does not grade shifts (quality.md "Who grades whom").
  {
    // quoted text with spaces is an argument (a redo note that quotes the command), a quoted single word is its value
    const m = /quality\.mjs\s+(run|runfile|grade)\b[^\n|;&]*--routine[= ]+([\w-]+)/.exec(ran.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => (/\s/.test(q) ? '""' : q.slice(1, -1))));
    if (m) {
      const [, sub, named] = m;
      if (sub !== 'grade' && ((routine === 'supervisor' && named !== 'supervisor') || (routine !== 'supervisor' && ['supervisor', 'scout'].includes(named)))) block(`quality.mjs ${sub} --routine ${named}: a routine records only its own run (${routine})`);
      if (sub === 'grade' && routine === 'shift' && named === 'shift') block('a shift does not grade shifts: the supervisor does (quality.md "Who grades whom")');
    }
  }
  const xpost = /\bx:post\b/.test(c) || /\b(tsx|node|bun|deno|ts-node)\b[^\n|;&]*\bx-post\.(ts|js|mjs)\b/.test(ran);
  if (xpost && !/--dry-run/.test(c)) {
    const today = new Date().toLocaleDateString('en-CA');
    let passed = false;
    try {
      // the pass must be today's, for X, and for the same post file
      const file = c.match(/--file[= ]+(\S+)/)?.[1] ?? '';
      passed = !!file && readFileSync(join(STATE, 'sent.jsonl'), 'utf8').split('\n').filter(Boolean).some((l) => {
        const x = JSON.parse(l);
        return x.day === today && x.channel === 'x' && typeof x.file === 'string' && (x.file === file || x.file.endsWith(`/${file.replace(/^.*\//, '')}`));
      });
    } catch {
      /* no pass yet */
    }
    if (routine === 'supervisor' || routine === 'scout' || !passed) block('an X post goes out only after scripts/quality/outward.mjs --channel x passed today');
  }
  if (routine === 'supervisor' || routine === 'scout') {
    if (/\b(pr|issue)\s+(merge|create|review|close|edit|comment|reopen)\b/.test(c)) block(`the ${routine} never touches PRs or issues`);
    if (/\bgit(-archestack)?\b[^|;&]*\b(push|commit|merge|rebase)\b/.test(c)) block(`the ${routine} writes no code and pushes nothing`);
    // The same through other doors: an API write, a workflow, a release, a deploy, a publish.
    if (/\bgh(-archestack)?\s+api\b[^\n|;&]*(\s-X\s*(POST|PUT|PATCH|DELETE)|\s--method[= ]+(POST|PUT|PATCH|DELETE)|\s-[fF]\s|\s--(raw-)?field\s|\s--input\s)/i.test(ran)) block(`the ${routine} changes nothing on GitHub: no API write`);
    if (/\bgh(-archestack)?\s+(workflow\s+(run|enable|disable)|release\s+(create|delete|edit|upload)|repo\s+(create|delete|edit|rename|archive|fork)|(secret|variable)\s+(set|delete)|run\s+(rerun|cancel|delete)|label\s+(create|delete|edit))\b/.test(ran)) block(`the ${routine} starts no workflow and changes no repo, release, secret or label`);
    if (/\bwrangler\s+(deploy|publish|delete|rollback|secret|versions\s+(deploy|upload)|pages\s+deploy|kv\b[^\n|;&]*\b(put|delete)|d1\s+execute|r2\b[^\n|;&]*\b(put|delete))\b|\b(npm|pnpm|yarn)\s+publish\b|\bops:(deploy|push)\b|agent-team-gate\.sh["']?\s+deploy\b/.test(ran)) block(`the ${routine} deploys and publishes nothing`);
  }
  if (routine === 'scout') {
    // The scout reads the web (WebFetch/WebSearch) and writes its report under the state folder. Its Bash is an allowlist: nothing here
    // can install, download, fetch, run a script from elsewhere or send data out. Segments are split outside quotes (a `|` in a grep
    // pattern is not a command), and quoted text is not a redirect.
    const OKX = /^(ls|cat|head|tail|wc|grep|rg|date|echo|printf|jq|sort|uniq|cut|diff|test|true|pwd|cd|git-archestack\s+(-C\s+\S+\s+)?(log|diff|status|show)\b|node\s+\S*scripts\/quality\/(effectiveness|protected|quality)\.mjs\s+(report|check|audit|status|list|lesson\s+list|redo\s+list)\b)/;
    const inert = ran.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => (q[0] === '"' ? q.replace(/[^$`(]/g, ' ') : '  ')); // what the shell itself reads
    if (/`|\$\(|<\(/.test(inert)) block('the scout runs no command substitution');
    if (/\$\{?\w*(TOKEN|SECRET|PASSWORD|KEY)\w*/i.test(ran) || /(^|[\s=/])(\.env(\.\w+)?|\.ssh|\.aws|\.npmrc|\.netrc|\.gnupg|\.claude\.json|credentials\.json)([\s/;:|&)]|$)/im.test(ran.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => (/\s/.test(q) ? '""' : q.slice(1, -1))))) block('the scout reads no secrets or env files');
    for (const seg of splitShell(ran)) {
      const t = seg.trim().replace(/^\(+/, '');
      if (!t) continue;
      const bare = blank(t);
      if (!OKX.test(t)) block(`the scout's Bash is limited to read commands and \`effectiveness|protected|quality\` read subcommands (got: ${t.slice(0, 50)})`);
      if ((/^sort\b/.test(t) && /\s(-o|--output)\b/.test(bare)) || (/^git-archestack\b/.test(t) && /\s--output\b/.test(bare)) || /\s--record\b/.test(bare)) block('the scout writes only through redirects into the state folder scout/');
      // a redirect target is resolved like any other path: the state folder scout/, wherever the state folder is
      const scoutDir = lc(P.realPath(join(STATE, 'scout')));
      for (const m of t.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => (/\s/.test(q) ? '""' : q)).replace(/\d?>&\d/g, '').matchAll(/(?:^|[^0-9&>-])>>?\s*(?!&)(\S+)/g)) {
        const target = unq(m[1]);
        const r = absOf(target, null);
        if (target !== '/dev/null' && !/\/quality\/scout\//.test(target) && !(r && !r.pattern && under(lc(r.abs), scoutDir))) block('the scout redirects output only into the state folder scout/');
      }
    }
  }
}
process.exit(0);
