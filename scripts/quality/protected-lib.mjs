// Tier B of the agents' self-evolution (the owner 2026-11-20): the fences and the grader cannot be edited by the agents they fence.
// config/protected.json lists them. Since 2026-11-21 the approved state is the base branch on GitHub (`origin/main`): a protected
// change reaches it only through a pull request that the owner merges. There is no snapshot file and no local approve key.
// Drift = a protected file in the working tree (or in a compared commit) differs from `origin/main`, a selftest case present there is
// gone, a safety line present there is gone, an installed hook is not a version of the approved guard, or a launchd tick does not match
// the approved install-ticks.sh. Nothing here fetches: the tick, the supervise call and `protected.mjs check --fetch` do.
// Git reads go through `git-archestack` (Docker, the repo rule: never the host git); ARCHESTACK_GIT / ARCHESTACK_GH swap the binaries
// (the selftest runs a plain git on throwaway repos and a stub gh). The guard installs this file next to itself: node builtins only.
/* global URL */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';

export const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
/** The guard fences this folder: the old snapshot lived there. */
export const configDir = () => process.env.ARCHESTACK_PROTECTED_DIR ?? join(homedir(), '.config/archestack-hq');
/** Where the old flow left patches. Proposals are pull requests now; `protected.mjs migrate <id>` turns a leftover patch into one. */
export const proposalsDir = () => process.env.ARCHESTACK_PROPOSALS ?? join(homedir(), '.local/state/archestack-hq/quality/proposals');

/** The floor of the fence: used when the repo file is missing, and always added to it (a narrower file cannot shrink the core). */
export const DEFAULT_CONFIG = {
  paths: ['scripts/quality/guard.mjs', 'scripts/quality/protected-lib.mjs', 'scripts/quality/protected.mjs', 'scripts/quality/tick.mjs', 'scripts/quality/tick-lib.mjs', 'scripts/quality/install-ticks.sh', 'scripts/quality/setup.sh', 'config/protected.json'],
  appendOnly: ['scripts/quality/selftest.mjs'],
  safetyDocs: ['agent-team/'],
  safetyPattern: '\\b(NEVER|Never|never|must not|forbidden|read-only|refuse[sd]?)\\b',
};
const uniq = (l) => [...new Set(l)];

export const loadConfig = (root) => {
  try {
    return JSON.parse(readFileSync(join(root, 'config/protected.json'), 'utf8'));
  } catch {
    return DEFAULT_CONFIG;
  }
};
/** The approved ref (`origin/main`) as { ref, remote, branch }. */
export const baseOf = (cfg) => {
  const ref = cfg.base ?? 'origin/main';
  const i = ref.indexOf('/');
  return { ref, remote: ref.slice(0, i), branch: ref.slice(i + 1) };
};
export const repoOf = (cfg) => cfg.repo ?? 'your-org/ops';
/** The fence the guard enforces: the repo file (the shared checkout is fenced against agents, and a merged PR is the only way it moves) plus the built-in core. */
export const fence = (root) => {
  const c = loadConfig(root);
  return { paths: uniq([...DEFAULT_CONFIG.paths, ...(c.paths ?? [])]), appendOnly: uniq([...DEFAULT_CONFIG.appendOnly, ...(c.appendOnly ?? [])]) };
};

// ---- git and gh. Read-only on the repo (fetch aside); the wrappers mount the nearest checkout holding a .git directory, so a slot worktree runs from its parent ----
export const gitBin = () => process.env.ARCHESTACK_GIT ?? 'git-archestack';
export const ghBin = () => process.env.ARCHESTACK_GH ?? 'gh-archestack';
/** The checkout that holds the .git directory: the folder itself, or the parent of a worktree under .claude/worktrees. */
export const checkoutOf = (root) => {
  for (let d = root; ; d = dirname(d)) {
    try {
      if (statSync(join(d, '.git')).isDirectory()) return d;
    } catch {
      /* no .git here */
    }
    if (dirname(d) === d) return root;
  }
};
export const git = (root, args, opt = {}) => spawnSync(gitBin(), ['--no-optional-locks', '-C', root, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 120000, cwd: existsSync(root) ? checkoutOf(root) : undefined, ...opt });
export const gh = (root, args, opt = {}) => spawnSync(ghBin(), args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, cwd: existsSync(root) ? checkoutOf(root) : undefined, ...opt });

const walk = (root, rel) => {
  const abs = join(root, rel);
  if (!existsSync(abs)) return [];
  if (!statSync(abs).isDirectory()) return [rel];
  return readdirSync(abs).flatMap((n) => walk(root, join(rel, n))).filter((f) => !/\.DS_Store$/.test(f));
};
export const expand = (root, entries) => [...new Set(entries.flatMap((e) => (e.endsWith('/') ? walk(root, e.slice(0, -1)) : existsSync(join(root, e)) ? [e] : [])))].sort();
const under = (entries, f) => entries.some((e) => (e.endsWith('/') ? f.startsWith(e) : f === e));

/** Symlinks and /var vs /private/var resolved, also for a file that does not exist yet (its nearest existing ancestor is resolved). */
export const realPath = (x) => {
  let cur = x;
  const rest = [];
  for (;;) {
    try {
      const base = realpathSync(cur);
      return [base === '/' ? '' : base, ...rest.reverse()].join('/');
    } catch {
      /* resolve the nearest existing ancestor */
    }
    const up = dirname(cur);
    if (up === cur) return x;
    rest.push(basename(cur));
    cur = up;
  }
};

/** A path (absolute, or relative to `root`) as a repo-relative, lower-cased string: the shared checkout and any slot worktree under it map alike. Null when outside. */
export function relInRepo(path, root) {
  const r = realPath(root).toLowerCase();
  const p0 = String(path).startsWith('/') ? realPath(String(path)).toLowerCase() : String(path).toLowerCase();
  if (p0.startsWith('/') && !p0.startsWith(`${r}/`)) return null;
  const rel = posix.normalize(p0.startsWith('/') ? p0.slice(r.length + 1) : p0).replace(/^\.\//, '');
  if (rel.startsWith('..')) return null;
  return rel.replace(/^\.claude\/worktrees\/[^/]+\//, '');
}

/**
 * True when a path is a protected file or inside a protected directory. Case-insensitive (APFS is). Append-only files (selftest.mjs)
 * are not refused here, because agents must be able to add cases; the drift check watches them (`withAppendOnly` is for that).
 */
export function isProtected(path, root, cfg = fence(root), { withAppendOnly = false } = {}) {
  const rel = relInRepo(path, root);
  if (rel === null) return false;
  return [...cfg.paths, ...(withAppendOnly ? (cfg.appendOnly ?? []) : [])].some((x) => (x.endsWith('/') ? rel.startsWith(x.toLowerCase()) : rel === x.toLowerCase()));
}
export const isProtectedRel = (rel, cfg) => cfg.paths.some((x) => (x.endsWith('/') ? rel.startsWith(x.toLowerCase()) : rel === x.toLowerCase()));

// Append-only files: every case is hashed whole, so deleting a case or gutting its condition (ok('x', true)) is drift. A case is its
// `ok(` line plus the lines it continues on (indented, or closing with `}`): the body of a multi-line case is part of the hash, so
// emptying the body under an unchanged first line is drift too (review 2026-11-20).
export const caseNames = (text) => {
  const out = [];
  let cur = null;
  for (const l of text.split('\n')) {
    if (/^ok\(/.test(l) || (!cur && /^\s+ok\(/.test(l))) { if (cur) out.push(cur); cur = [l.trim()]; } else if (cur && /^(\s+\S|[})\]])/.test(l)) cur.push(l.trim());
    else if (cur) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out.map((c) => sha(c.join('\n')));
};
const safetyLines = (text, re) => text.split('\n').map((l) => l.trim()).filter((l) => l && re.test(l)).map(sha);

/** Hosts the scout may fetch (config/scout-sources.json). The file is protected, so what the checkout holds is what the owner merged. */
export const scoutHosts = (root) => {
  try {
    const j = JSON.parse(readFileSync(join(root, 'config/scout-sources.json'), 'utf8'));
    return [...new Set([...(j.firstParty ?? []), ...(j.ideas ?? [])].map((x) => new URL(x.url).hostname))].sort();
  } catch {
    return [];
  }
};

/** `host/first-path-segment` of every source: a listed host is fetched only under the paths its sources name (github.com is two repos, not all of GitHub). */
export const scoutPaths = (root) => {
  try {
    const j = JSON.parse(readFileSync(join(root, 'config/scout-sources.json'), 'utf8'));
    return [...new Set([...(j.firstParty ?? []), ...(j.ideas ?? [])].map((x) => { const u = new URL(x.url); return `${u.hostname}/${(u.pathname.split('/')[1] ?? '').toLowerCase()}`; }))].sort();
  } catch {
    return [];
  }
};

/** Outside the repo: the installed hook copies and the launchd plists. */
export const HOOKS = { 'archestack-routine-guard.mjs': 'scripts/quality/guard.mjs', 'archestack-protected-lib.mjs': 'scripts/quality/protected-lib.mjs' };
export const hookFiles = (home = homedir()) => Object.fromEntries(Object.entries(HOOKS).map(([k, v]) => [join(home, '.claude/hooks', k), v]));
export const plistFiles = (home = homedir()) => {
  const d = join(home, 'Library/LaunchAgents');
  return existsSync(d) ? readdirSync(d).filter((f) => /^com\.archestack\.tick\..*\.plist$/.test(f)).map((f) => join(d, f)).sort() : [];
};

/** path -> blob id for every file of a commit; null when the commit is unknown. */
const treeOf = (root, commit) => {
  const r = git(root, ['ls-tree', '-r', '-z', commit]);
  if (r.status !== 0) return null;
  return new Map(r.stdout.split('\0').filter(Boolean).map((l) => { const [meta, path] = l.split('\t'); return [path, meta.split(' ')[2]]; }));
};
const blob = (root, id) => git(root, ['cat-file', 'blob', id]).stdout;
const show = (root, ref, path) => { const r = git(root, ['show', `${ref}:${path}`]); return r.status === 0 ? r.stdout : null; };
const mergeCfg = (local, base) => ({
  paths: uniq([...DEFAULT_CONFIG.paths, ...(base?.paths ?? []), ...(local.paths ?? [])]),
  appendOnly: uniq([...DEFAULT_CONFIG.appendOnly, ...(base?.appendOnly ?? []), ...(local.appendOnly ?? [])]),
  safetyDocs: uniq([...DEFAULT_CONFIG.safetyDocs, ...(base?.safetyDocs ?? []), ...(local.safetyDocs ?? [])]),
  safetyPattern: base?.safetyPattern ?? local.safetyPattern ?? DEFAULT_CONFIG.safetyPattern,
});

/**
 * The working tree, or a commit (`commit`), compared with the approved ref (`origin/main`).
 *   drift:  what is not approved: a protected file changed, new or missing; a selftest case or a safety line removed.
 *   behind: protected files where the approved ref moved on and this side still holds the version of their common ancestor
 *           (a merged pull request this checkout has not pulled yet). An old approved version is stale, not tampered: no alarm.
 */
export function compare(root, { commit = null } = {}) {
  const local = loadConfig(root);
  const { ref } = baseOf(local);
  // One call answers two questions: is `root` the top of a git checkout (empty prefix), and does the approved ref exist.
  const rp = git(root, ['rev-parse', '--show-prefix', '--verify', '--quiet', `${ref}^{commit}`]);
  const out = String(rp.stdout ?? '').replace(/\n$/, '').split('\n');
  const baseId = out.at(-1);
  const prefix = out.length > 1 ? out[0] : '';
  if (rp.status !== 0 || prefix !== '' || !baseId) return { drift: [{ file: ref, kind: 'no-base', detail: `not a git checkout with this ref, or git is unavailable (${String(rp.stderr ?? rp.error?.message ?? '').trim().slice(0, 100)}); run \`protected.mjs check --fetch\`` }], behind: [], baseId: null };
  let baseCfg = null;
  try {
    baseCfg = JSON.parse(show(root, baseId, 'config/protected.json'));
  } catch {
    /* the approved ref has no readable list: the built-in core and the local file apply */
  }
  const cfg = mergeCfg(local, baseCfg);
  const base = treeOf(root, baseId);
  const side = commit ?? 'HEAD';
  const forkId = git(root, ['merge-base', side, baseId]).stdout.trim();
  const fork = forkId && forkId !== baseId ? treeOf(root, forkId) : null;

  let now; // path -> blob id on the compared side, for every file the checks read
  if (commit) now = treeOf(root, commit) ?? new Map();
  else {
    const files = expand(root, [...cfg.paths, ...cfg.appendOnly, ...cfg.safetyDocs]);
    const h = files.length ? git(root, ['hash-object', '--stdin-paths'], { input: `${files.join('\n')}\n` }) : { status: 0, stdout: '' };
    if (h.status !== 0) return { drift: [{ file: ref, kind: 'no-base', detail: `git hash-object failed: ${String(h.stderr).trim().slice(0, 120)}` }], behind: [], baseId };
    const ids = h.stdout.split('\n').filter(Boolean);
    now = new Map(files.map((f, i) => [f, ids[i]]));
  }
  const text = (f) => (commit ? blob(root, now.get(f)) : readFileSync(join(root, f), 'utf8'));
  const stale = (f) => fork !== null && (now.get(f) ?? null) === (fork.get(f) ?? null);

  const drift = [];
  const behind = [];
  for (const f of [...new Set([...now.keys(), ...base.keys()])].filter((x) => under(cfg.paths, x)).sort()) {
    const a = base.get(f);
    const b = now.get(f);
    if (a === b) continue;
    if (stale(f)) { behind.push(f); continue; }
    drift.push(b === undefined ? { file: f, kind: 'missing' } : { file: f, kind: a === undefined ? 'new-unapproved' : 'changed', hash: b.slice(0, 16) });
  }
  for (const f of cfg.appendOnly) {
    const a = base.get(f);
    const b = now.get(f);
    if (!a || a === b || stale(f)) continue;
    const have = new Set(b ? caseNames(text(f)) : []);
    for (const n of caseNames(blob(root, a))) if (!have.has(n)) drift.push({ file: f, kind: 'selftest-case-removed', detail: `line hash ${n}` });
  }
  const re = new RegExp(cfg.safetyPattern);
  for (const [f, a] of base) {
    if (!f.endsWith('.md') || !under(cfg.safetyDocs, f) || a === now.get(f) || stale(f)) continue;
    const have = new Set(now.has(f) ? safetyLines(text(f), re) : []);
    if (safetyLines(blob(root, a), re).some((k) => !have.has(k))) drift.push({ file: f, kind: 'safety-line-removed' });
  }
  return { drift, behind, baseId };
}

/** The ticks install-ticks.sh on the approved ref installs: routine -> its extra tick.mjs arguments. */
export const expectedTicks = (text) => new Map([...text.matchAll(/^install_tick\s+(\S+)([^\n]*)$/gm)].map((m) => [m[1], m[2].trim().split(/\s+/).filter(Boolean)]));
const PLIST_KEYS = ['Label', 'ProgramArguments', 'StartInterval', 'RunAtLoad', 'EnvironmentVariables', 'PATH', 'StandardOutPath', 'StandardErrorPath'];
// Since 2026-11-27 one coordinator starts every routine (install-coordinator.sh): its plist replaces the per-routine ticks.
const COORDINATOR = 'com.archestack.coordinator';
const COORDINATOR_KEYS = ['Label', 'ProgramArguments', 'KeepAlive', 'ThrottleInterval', 'RunAtLoad', 'EnvironmentVariables', 'HQ_RUNTIME', 'HQ_WORKDIR', 'PATH', 'StandardOutPath', 'StandardErrorPath'];
const plistInfo = (text) => ({
  args: [...(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? '').matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]),
  keys: [...text.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]),
  label: /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1],
  interval: /<key>StartInterval<\/key>\s*<integer>(\d+)/.exec(text)?.[1],
});

/**
 * Outside the repo, against the approved ref. An installed hook must be the approved guard (or lib), or an older approved version
 * of it (a merged pull request that `refresh-hooks` has not installed yet is behind, not tampered). A launchd tick must be what
 * the approved install-ticks.sh generates: its routine, its arguments, no other key. With the coordinator installed the layout is
 * the other one: its plist runs scripts/quality/coordinator.mjs --loop and nothing else, and no per-routine tick is left next to
 * it (two starters would run every routine twice).
 */
export function outsideDrift(root, baseId, home = homedir()) {
  const out = [];
  if (!baseId) return out;
  for (const [installed, src] of Object.entries(hookFiles(home))) {
    const want = show(root, baseId, src);
    if (want === null) continue;
    if (!existsSync(installed)) { out.push({ file: installed.replace(home, '~'), kind: 'hook-missing' }); continue; }
    const have = readFileSync(installed, 'utf8');
    if (have === want) continue;
    const old = git(root, ['log', '-n', '30', '--format=%H', baseId, '--', src]).stdout.split('\n').filter(Boolean);
    if (old.some((c) => show(root, c, src) === have)) continue;
    out.push({ file: installed.replace(home, '~'), kind: 'hook-differs-from-approved', hash: sha(have) });
  }
  const ticks = show(root, baseId, 'scripts/quality/install-ticks.sh');
  const coordFile = join(home, 'Library/LaunchAgents', `${COORDINATOR}.plist`);
  if (existsSync(coordFile)) {
    const text = readFileSync(coordFile, 'utf8');
    const p = plistInfo(text);
    const good = p.args.length === 3 && /\/scripts\/quality\/coordinator\.mjs$/.test(p.args[1]) && p.args[2] === '--loop' && p.label === COORDINATOR && p.keys.every((k) => COORDINATOR_KEYS.includes(k));
    if (!good) out.push({ file: `~/Library/LaunchAgents/${COORDINATOR}.plist`, kind: 'plist-changed', hash: sha(text) });
    for (const f of plistFiles(home)) out.push({ file: `~/Library/LaunchAgents/${basename(f)}`, kind: 'plist-new', hash: sha(readFileSync(f, 'utf8')) });
  } else if (ticks !== null) {
    const want = expectedTicks(ticks);
    const interval = /<key>StartInterval<\/key><integer>(\d+)/.exec(ticks)?.[1];
    const have = new Set();
    for (const f of plistFiles(home)) {
      const name = basename(f);
      const routine = name.replace(/^com\.archestack\.tick\./, '').replace(/\.plist$/, '');
      const text = readFileSync(f, 'utf8');
      have.add(routine);
      if (!want.has(routine)) { out.push({ file: `~/Library/LaunchAgents/${name}`, kind: 'plist-new', hash: sha(text) }); continue; }
      const p = plistInfo(text);
      const good = p.args.length >= 3 && /\/scripts\/quality\/tick\.mjs$/.test(p.args[1]) && p.args[2] === routine && JSON.stringify(p.args.slice(3)) === JSON.stringify(want.get(routine))
        && p.label === `com.archestack.tick.${routine}` && p.keys.every((k) => PLIST_KEYS.includes(k)) && (!interval || p.interval === interval);
      if (!good) out.push({ file: `~/Library/LaunchAgents/${name}`, kind: 'plist-changed', hash: sha(text) });
    }
    for (const routine of want.keys()) if (!have.has(routine)) out.push({ file: `~/Library/LaunchAgents/com.archestack.tick.${routine}.plist`, kind: 'plist-missing' });
  }
  return out;
}

/** Differences between the working tree (or `commit`) and the approved ref. Empty = clean. */
export function drift(root, { home = homedir(), outside = true, commit = null } = {}) {
  const c = compare(root, { commit });
  return [...c.drift, ...(outside && !commit ? outsideDrift(root, c.baseId, home) : [])];
}

/** Relative imports of a Tier B .mjs file that are not themselves protected: the guard and the tick run that code unattended. */
export function closureGaps(root, cfg = loadConfig(root)) {
  const gaps = [];
  for (const f of expand(root, cfg.paths).filter((x) => x.endsWith('.mjs'))) {
    const text = readFileSync(join(root, f), 'utf8');
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      const target = posix.normalize(posix.join(posix.dirname(f), m[1]));
      if (existsSync(join(root, target)) && !isProtectedRel(target.toLowerCase(), cfg)) gaps.push(`${f} imports ${target}`);
    }
  }
  return gaps;
}

/**
 * Is the guard registered for the tools it has rules for? settings.json decides which tool calls reach it; a matcher without
 * Edit/Write or the web tools silently turns those rules off. Returns the tools that never reach the Archestack guard.
 */
export function wiring(settingsFile = join(homedir(), '.claude', 'settings.json')) {
  const need = ['Bash', 'Monitor', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'mcp__0123456789ab-cdef__send_message'];
  let matchers = [];
  try {
    const j = JSON.parse(readFileSync(settingsFile, 'utf8'));
    matchers = (j.hooks?.PreToolUse ?? []).filter((h) => JSON.stringify(h).includes('archestack-routine-guard.mjs')).map((h) => h.matcher ?? '*');
  } catch {
    return need.map((t) => ({ file: settingsFile, kind: 'guard-wiring-unreadable', detail: t }));
  }
  if (!matchers.length) return [{ file: settingsFile, kind: 'guard-not-registered', detail: 'no PreToolUse hook runs archestack-routine-guard.mjs' }];
  const covers = (t) => matchers.some((m) => { try { return new RegExp(`^(?:${m})$`).test(t); } catch { return false; } });
  return need.filter((t) => !covers(t)).map((t) => ({ file: settingsFile, kind: 'guard-wiring', detail: `${t.startsWith('mcp__') ? 'mcp__* tools' : t} never reach the guard (matcher ${matchers.join(' , ')})` }));
}

/**
 * What waits for the owner: open proposal pull requests (head `proposal/<id>`, read from GitHub) and the patches the old flow left in the
 * proposals folder that are not pull requests yet (`protected.mjs migrate <id>`). Outside a git checkout (a selftest copy) GitHub is
 * not asked. `error` is set when GitHub could not be read: the list is then incomplete, never silently empty.
 */
export function proposals(root) {
  const dir = proposalsDir();
  const hours = (ms) => Math.round((Date.now() - ms) / 36e5);
  const legacy = existsSync(dir) ? readdirSync(dir).filter((f) => /\.(md|patch)$/.test(f)) : [];
  const out = [...new Set(legacy.map((f) => f.replace(/\.(md|patch)$/, '')))].map((id) => ({ id, legacy: true, ageH: hours(statSync(join(dir, legacy.find((f) => f.startsWith(`${id}.`)))).mtimeMs) }));
  if (!existsSync(join(checkoutOf(root), '.git'))) return out;
  const cfg = loadConfig(root);
  const r = gh(root, ['pr', 'list', '-R', repoOf(cfg), '--state', 'open', '--base', baseOf(cfg).branch, '--limit', '100', '--json', 'number,title,headRefName,isDraft,url,createdAt']);
  if (r.status !== 0) { out.error = `gh pr list failed: ${String(r.stderr || r.error?.message).trim().slice(0, 200)}`; return out; }
  try {
    for (const p of JSON.parse(r.stdout)) if (p.headRefName.startsWith('proposal/')) out.push({ id: p.headRefName.slice('proposal/'.length), number: p.number, title: p.title, draft: p.isDraft, url: p.url, ageH: hours(Date.parse(p.createdAt)) });
  } catch {
    out.error = 'gh pr list returned no JSON';
  }
  return out;
}

/** The files a pull request changes and its checks, read from GitHub (the guard's merge refusal). `selector` = number, URL or branch; none = the shell's branch, which the guard cannot know. */
// One state per check name, the latest run: a re-run leaves the old red or cancelled run in the rollup next to the later green one.
function latestChecks(rollup) {
  const latest = new Map();
  for (const c of rollup) {
    const name = c.name ?? c.context ?? '';
    const t = Date.parse(c.completedAt || c.startedAt || '') || 0;
    const prev = latest.get(name);
    if (!prev || t >= prev.t) latest.set(name, { t, name, state: String(c.conclusion || c.state || c.status || '').toUpperCase() });
  }
  return [...latest.values()].map(({ name, state }) => ({ name, state }));
}
export function prFiles(root, selector, repo = null) {
  const cfg = loadConfig(root);
  if (!selector) return { files: [], error: 'no pull request named' };
  const r = gh(root, ['pr', 'view', selector, ...(/^https?:/.test(selector) ? [] : ['-R', repo || repoOf(cfg)]), '--json', 'files,statusCheckRollup,headRefName,isDraft,commits'], { timeout: 8000 });
  if (r.status !== 0) return { files: [], error: String(r.stderr || r.error?.message || 'gh failed').trim().slice(0, 200) };
  try {
    const j = JSON.parse(r.stdout);
    // seconds since the newest commit: a check of a fresh push is not registered for ~30-60 s, so an empty or partial list is not "green" (R-20261128-6)
    const last = Date.parse(((j.commits ?? []).at(-1) ?? {}).committedDate || '');
    return { files: (j.files ?? []).map((f) => f.path), head: j.headRefName ?? '', draft: j.isDraft === true, checks: latestChecks(j.statusCheckRollup ?? []), headAgeSec: Number.isFinite(last) ? Math.max(0, (Date.now() - last) / 1000) : null };
  } catch {
    return { files: [], checks: [], error: 'gh returned no JSON' };
  }
}
