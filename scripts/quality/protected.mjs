#!/usr/bin/env node
// Tier B of the agents' self-evolution (the owner 2026-11-20). The fences (routine guard, tick, install scripts, the grader, the hard rules)
// are listed in config/protected.json. A routine cannot edit them; it opens a pull request into `main` and the owner merges it on GitHub.
// The merge is the approval: the approved state is `origin/main`. There is no local snapshot and no approve or apply key (2026-11-21).
//   check [--fetch] [--quiet]    exit 1 and list drift from origin/main (the watchdog, the 12 h cycle and the supervise call read this)
//   check --commit <rev>         the same for a commit instead of the working tree
//   pr-check --head <branch>     the pull request check (.github/workflows/protected-pr.yml): fails a pull request that changes a protected
//                                path unless its branch is proposal/<id>; HEAD of --root is the PR's merge commit
//   propose <id> "<title>" "<why, metric, risk>" <rel>=<edited copy> [...] [--dry-run]
//                                turn edited COPIES into one commit on top of origin/main (built from tree objects: no checkout, no
//                                index, no working-tree edit), push it to `proposal/<id>` and open the pull request. The selftest runs on a
//                                scratch export of that commit; red because of the change = a draft PR with the failing lines. The same id
//                                again updates the same PR. At least one file is protected; a selftest case or a doc that belongs to the
//                                change rides in the same PR.
//   migrate <id> [--dry-run]     a patch the old flow left in the proposals folder becomes a pull request the same way
//   list                         proposal pull requests waiting for the owner, and old-flow patches not yet pull requests
//   refresh-hooks                copy the guard and its lib from origin/main into ~/.claude/hooks (the supervise call runs this)
// --root <dir>: the tree to read (default: this repo). --repo <dir>: the checkout whose git objects hold origin/main (default: --root).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import { ROOT } from './lib.mjs';
import { baseOf, checkoutOf, closureGaps, compare, gh, git, gitBin, HOOKS, isProtected, loadConfig, outsideDrift, proposals, proposalsDir, repoOf, sha, wiring } from './protected-lib.mjs';

const raw = process.argv.slice(2);
const VAL = ['root', 'repo', 'head', 'commit'];
const FLAG = ['fetch', 'quiet', 'dry-run'];
const opts = {};
const a = [];
const cmd = raw.find((x) => !x.startsWith('--'));
for (let i = raw.indexOf(cmd) + 1; i < raw.length; i++) {
  const m = /^--(.+)$/.exec(raw[i]);
  if (m && VAL.includes(m[1])) opts[m[1]] = raw[++i];
  else if (m && FLAG.includes(m[1])) opts[m[1]] = true;
  else a.push(raw[i]);
}
const root = opts.root ?? ROOT;
const repo = opts.repo ?? root;
const dry = Boolean(opts['dry-run']);
const hookHome = process.env.ARCHESTACK_HOOK_HOME ?? homedir();
const die = (m) => { console.error(`protected: ${m}`); process.exit(2); };
const sh = (c, args, o = {}) => spawnSync(c, args, { encoding: 'utf8', ...o });
const must = (r, what) => {
  if (r.status !== 0) die(`${what} failed: ${String(r.stderr || r.stdout || r.error?.message).trim().slice(0, 400)}`);
  return String(r.stdout).trim();
};
const cfg = loadConfig(root);
const B = baseOf(cfg);
const slug = repoOf(cfg);
const G = (args, o) => git(repo, args, o);

/** A scratch export of a commit (no .git), optionally with edits on top; the selftest runs there, never in the live tree. */
const selftestAt = (commit, edits = []) => {
  const d = mkdtempSync(join(tmpdir(), 'archestack-verify-'));
  try {
    const x = sh('bash', ['-c', 'set -o pipefail; "$1" --no-optional-locks -C "$2" archive "$3" | tar -x -C "$4"', 'bash', gitBin(), repo, commit, d], { cwd: checkoutOf(repo) });
    if (x.status !== 0) return { ok: false, fails: [`could not export ${commit}: ${x.stderr}`], cases: 0 };
    for (const e of edits) { mkdirSync(dirname(join(d, e.rel)), { recursive: true }); writeFileSync(join(d, e.rel), e.data); }
    // The export has no node_modules (R-20261129-1): cases that import a package (watch.mjs → playwright-core) crash without it. Link the checkout's copy, read-only use.
    const deps = [join(repo, 'node_modules'), join(checkoutOf(repo), 'node_modules')].find((p) => existsSync(p));
    if (deps && !existsSync(join(d, 'node_modules'))) symlinkSync(deps, join(d, 'node_modules'));
    const r = sh('node', [join(d, 'scripts/quality/selftest.mjs')], { timeout: 300000, env: { ...process.env, ARCHESTACK_PROTECTED_DIR: join(d, '.verify-config') } });
    const lines = (r.stdout + r.stderr).split('\n');
    const fails = lines.filter((l) => /^FAIL/.test(l)).map((l) => l.replaceAll(d, '<scratch>'));
    return { ok: r.status === 0, fails: r.status === 0 || fails.length ? fails : [`selftest exited ${r.status ?? r.signal} with no FAIL line: ${lines.filter(Boolean).slice(-3).join(' | ').slice(0, 300)}`], cases: lines.filter((l) => /^(ok {2}|FAIL)/.test(l)).length };
  } finally { rmSync(d, { recursive: true, force: true }); }
};
const caseName = (l) => l.split('  -> ')[0];

/**
 * The tree of `treeish` (null = empty) with `edits` ([{ rel, blob, mode }]) applied, built with ls-tree and mktree only: no index, no
 * checkout, no working-tree edit. (The GitHub API cannot do this for .github/workflows with the archestack token, and the git wrapper
 * runs in Docker, where a temporary index file is out of reach.)
 */
function treeWith(treeish, edits) {
  const below = new Map();
  for (const e of edits) { const [head, ...rest] = e.rel.split('/'); below.set(head, [...(below.get(head) ?? []), { ...e, rel: rest.join('/') }]); }
  const entries = new Map(treeish ? must(G(['ls-tree', '-z', treeish]), 'ls-tree').split('\0').filter(Boolean).map((l) => { const [meta, name] = l.split('\t'); const [mode, type, id] = meta.split(' '); return [name, { mode, type, id }]; }) : []);
  for (const [head, sub] of below) {
    if (sub.length === 1 && sub[0].rel === '') { entries.set(head, { mode: sub[0].mode, type: 'blob', id: sub[0].blob }); continue; }
    const cur = entries.get(head);
    if (cur && cur.type !== 'tree') die(`${head} is a file on ${B.ref}, not a folder: cannot put ${sub[0].rel} below it`);
    entries.set(head, { mode: '040000', type: 'tree', id: treeWith(cur?.id ?? null, sub) });
  }
  const input = [...entries].sort(([x], [y]) => (x < y ? -1 : 1)).map(([name, e]) => `${e.mode} ${e.type} ${e.id}\t${name}\0`).join('');
  return must(G(['mktree', '-z'], { input }), 'mktree');
}

/** edits: [{ rel, data: Buffer, exec }]. Verifies, commits on top of the approved ref, pushes `proposal/<id>`, opens or updates the PR. */
function openProposal({ id, title, why, edits }) {
  for (const e of edits) if (e.rel.startsWith('/') || normalize(e.rel).startsWith('..') || normalize(e.rel) !== e.rel) die(`${e.rel}: name each file by its path inside the repo (scripts/quality/tick.mjs)`);
  if (!edits.some((e) => isProtected(e.rel, root, undefined))) die(`nothing protected in ${edits.map((e) => e.rel).join(', ')} (a selftest case alone is Tier A too): edit it directly, with a failing selftest case first`);
  must(G(['fetch', '-q', B.remote, B.branch]), `git fetch ${B.remote} ${B.branch}`);
  const baseId = must(G(['rev-parse', '--verify', `${B.ref}^{commit}`]), 'rev-parse');
  const baseTree = must(G(['rev-parse', '--verify', `${B.ref}^{tree}`]), 'rev-parse tree');
  const modes = new Map(must(G(['ls-tree', '-r', '-z', baseId]), 'ls-tree').split('\0').filter(Boolean).map((l) => { const [meta, path] = l.split('\t'); const [mode, , blob] = meta.split(' '); return [path, { mode, blob }]; }));
  for (const e of edits) e.blob = must(G(['hash-object', '--stdin', '--path', e.rel], { input: e.data }), 'hash-object');
  const changed = edits.filter((e) => modes.get(e.rel)?.blob !== e.blob);
  if (!changed.length) die(`the edited ${edits.length > 1 ? 'copies equal' : 'copy equals'} ${B.ref}: nothing to propose`);

  const after = selftestAt(baseId, changed);
  // Red: is it this change, or is the approved branch red already? Only failures the change adds make the PR a draft.
  const before = after.ok ? null : selftestAt(baseId);
  const old = new Set((before?.fails ?? []).map(caseName));
  const added = after.fails.filter((l) => !old.has(caseName(l)));
  const cut = (l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l);
  const verdict = after.ok ? `PASS (${after.cases} cases)` : added.length ? `FAIL: this change adds ${added.length} failing case(s)` : `no new failure, but ${B.ref} is already red (${after.fails.length} failing case(s) with and without this change)`;
  const touched = changed.map((e) => e.rel);
  const prereq = [
    'The merge is the only step. After it:',
    ...(touched.some((f) => /^scripts\/quality\/(guard|protected-lib)\.mjs$/.test(f)) ? ['- the installed guard in `~/.claude/hooks` is replaced by the next supervise call (at most 4 h): `protected.mjs refresh-hooks` copies it from `origin/main`. Until then the installed copy is an older approved version: `check` reports no drift.'] : []),
    ...(touched.includes('scripts/quality/install-ticks.sh') ? ['- `bash scripts/quality/install-coordinator.sh` runs once (the coordinator reads the merged routine table at its next tick; `bash scripts/quality/install-ticks.sh` is the rollback to one launchd tick per routine): `check` reports `plist-changed` or `plist-new` until the installed layout matches.'] : []),
    ...(touched.some((f) => /^scripts\/quality\/(tick|tick-lib)\.mjs$/.test(f)) ? ['- the ticks run the new code from the shared checkout once it holds the merged commit; until then `check` reports it as BEHIND, not drift.'] : []),
  ].join('\n');
  const body = [
    '## What', title, '', ...changed.map((e) => `- \`${e.rel}\`${modes.has(e.rel) ? '' : ' (new file)'}${isProtected(e.rel, root) ? ' (protected)' : ''}`), '',
    '## Why, metric, risk', why, '',
    '## Selftest', `\`scripts/quality/selftest.mjs\` on a scratch export of \`${B.ref}\` (${baseId.slice(0, 7)}) with this change: **${verdict}**`,
    ...(added.length ? ['', 'Failing because of this change:', '```', ...added.slice(0, 10).map(cut), '```'] : []),
    ...(!after.ok && after.fails.length > added.length ? ['', `Already failing on \`${B.ref}\` without this change:`, '```', ...after.fails.filter((l) => old.has(caseName(l))).slice(0, 10).map(cut), '```'] : []), '',
    '## Release prerequisites', prereq, '',
    'An agent merges this pull request once every check is green (the owner 2026-11-22: agents approve their own Tier B changes, the owner reviews them after the merge through the `owner-review` label). A proposal that cuts a safety line or a selftest case fails the protected-paths check and only the owner merges it.',
  ].join('\n');
  const red = added.length > 0;
  if (dry) { console.log(`dry run, nothing pushed. Would open ${red ? 'a DRAFT ' : 'a '}PR proposal/${id} -> ${B.branch}:\n\n${body}`); return red ? 1 : 0; }

  // The commit is built from tree objects on top of the approved commit and pushed: the checkout, its index and its files are not touched.
  for (const e of changed) { e.mode = modes.get(e.rel)?.mode ?? (e.exec ? '100755' : '100644'); must(G(['hash-object', '-w', '--stdin', '--path', e.rel], { input: e.data }), 'hash-object -w'); }
  const subject = /^[a-z]+(\([^)]+\))?!?: \S/.test(title) ? title : `chore: ${title}`;
  const commit = must(G(['commit-tree', treeWith(baseTree, changed), '-p', baseId, '-m', subject, '-m', why]), 'commit-tree');
  must(G(['push', '-q', '--force', B.remote, `${commit}:refs/heads/proposal/${id}`]), 'git push');
  const ghr = (args) => gh(repo, args);
  const open = JSON.parse(must(ghr(['pr', 'list', '-R', slug, '--head', `proposal/${id}`, '--state', 'open', '--json', 'number,url,isDraft']), 'gh pr list') || '[]')[0];
  let url;
  if (open) {
    must(ghr(['pr', 'edit', String(open.number), '-R', slug, '--title', subject, '--body', body, '--add-label', 'owner-review']), 'gh pr edit');
    if (open.isDraft !== red) must(ghr(['pr', 'ready', String(open.number), '-R', slug, ...(red ? ['--undo'] : [])]), 'gh pr ready');
    url = open.url;
  } else url = must(ghr(['pr', 'create', '-R', slug, '--base', B.branch, '--head', `proposal/${id}`, '--title', subject, '--body', body, '--label', 'owner-review', ...(red ? ['--draft'] : [])]), 'gh pr create').split('\n').at(-1);
  console.log(`proposal ${id}: selftest ${verdict}. ${red ? 'Draft pull request' : 'Pull request'}: ${url}\nMerge it yourself once every check is green (gh-archestack pr checks --watch, then pr merge); the owner reviews it afterwards (label owner-review). Fix a red one by running propose again with the same id.`);
  return red ? 1 : 0;
}

if (cmd === 'check') {
  if (opts.fetch) { const f = G(['fetch', '-q', B.remote, B.branch]); if (f.status !== 0) console.log(`protected: fetch failed, comparing with the last known ${B.ref} (${String(f.stderr).trim().slice(0, 120)})`); }
  const c = compare(root, opts.commit ? { commit: opts.commit } : {});
  const d = [...c.drift, ...(opts.commit ? [] : [...outsideDrift(root, c.baseId, hookHome), ...wiring(process.env.ARCHESTACK_SETTINGS || undefined), ...closureGaps(root).map((g) => ({ file: g.split(' ')[0], kind: 'closure-gap', detail: g }))])];
  if (c.behind.length && !opts.quiet) console.log(`BEHIND ${c.behind.length} protected file(s) are a merged pull request behind ${B.ref} (${c.behind.slice(0, 4).join(', ')}): the checkout pulling main brings them in. Not drift.`);
  if (!d.length) { if (!opts.quiet) console.log('protected: clean'); process.exit(0); }
  // the content hash is part of the line: the watchdog alerts once per distinct state, so a second edit to a drifted file is a new alert
  for (const x of d) console.log(`DRIFT ${x.kind} ${x.file}${x.hash ? ` @${x.hash}` : ''}${x.detail ? ` (${x.detail})` : ''}`);
  console.log(`the owner: these differ from ${B.ref}, the approved state. Wanted: open a pull request with \`node scripts/quality/protected.mjs propose <id> "<title>" "<why>" <rel file>=<edited copy>\` and merge it. Not wanted: \`git-archestack diff ${B.ref} -- <file>\`, then \`git-archestack checkout ${B.ref} -- <file>\`; for guard-wiring, edit ~/.claude/settings.json.`);
  process.exit(1);
} else if (cmd === 'pr-check') {
  const head = opts.head ?? die('pr-check --head <branch>');
  const c = compare(root, { commit: opts.commit ?? 'HEAD' });
  if (!c.drift.length) { console.log('protected: this pull request changes no protected path'); process.exit(0); }
  for (const x of c.drift) console.log(`PROTECTED ${x.kind} ${x.file}`);
  if (head.startsWith('proposal/')) {
    const cut = c.drift.filter((x) => /^(safety-line-removed|selftest-case-removed)$/.test(x.kind));
    if (cut.length) { console.log(`This proposal cuts ${cut.map((x) => `${x.kind} in ${x.file}`).join(', ')}: the owner merges this one himself. A routine never merges it; add one HUMAN-TASKS line and move on to other work.`); process.exit(1); }
    console.log('This is a proposal pull request: an agent merges it once every check is green, and the owner reviews it after the merge (label owner-review). the owner merges only a proposal that cuts a safety line or a selftest case.');
    process.exit(0);
  }
  console.log(`This pull request changes protected paths (config/protected.json), and only the owner merges such a change. Move the change into a proposal: \`node scripts/quality/protected.mjs propose <id> "<title>" "<why, metric, risk>" <rel file>=<copy of the file with your edit>\`, then drop it from this branch. A routine never merges a pull request with this check red.`);
  process.exit(1);
} else if (cmd === 'propose') {
  const [id, title, why, ...pairs] = a;
  const files = pairs.map((p) => { const i = p.indexOf('='); return i > 0 ? [p.slice(0, i), p.slice(i + 1)] : null; });
  if (!id || !title || !why || !files.length || files.some((f) => !f) || !/^[A-Za-z0-9._-]+$/.test(id)) die('usage: propose <id> "<title>" "<why, metric, risk>" <rel file>=<edited copy> [...] [--dry-run]');
  for (const [, copy] of files) if (!existsSync(copy)) die(`edited copy not found: ${copy}`);
  process.exit(openProposal({ id, title, why, edits: files.map(([r, copy]) => ({ rel: r.replace(/^\.\//, ''), data: readFileSync(copy), exec: r.endsWith('.sh') })) }));
} else if (cmd === 'migrate') {
  const id = a[0];
  const patch = join(proposalsDir(), `${id}.patch`);
  const note = join(proposalsDir(), `${id}.md`);
  if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || !existsSync(patch) || !existsSync(note)) die(`no old-flow patch ${id} in ${proposalsDir()}`);
  const text = readFileSync(note, 'utf8');
  const title = text.split('\n')[0].replace(/^#\s*/, '').replace(new RegExp(`^${id}:\\s*`), '');
  const why = (text.split(/^## Why, metric, risk\n/m)[1] ?? '').split(/^## /m)[0].trim() || title;
  const files = [...new Set([...readFileSync(patch, 'utf8').matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)].map((m) => m[2]))];
  if (!files.length) die(`${id}.patch names no file`);
  must(G(['fetch', '-q', B.remote, B.branch]), `git fetch ${B.remote} ${B.branch}`);
  // The patch is applied to the files as they are on the approved ref, in a scratch directory.
  const d = mkdtempSync(join(tmpdir(), 'archestack-migrate-'));
  let edits;
  try {
    for (const f of files) { const r = G(['show', `${B.ref}:${f}`]); if (r.status === 0) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), r.stdout); } }
    const ap = sh('patch', ['-p1', '-i', patch], { cwd: d });
    if (ap.status !== 0) die(`${id}.patch no longer applies to ${B.ref} (the file changed since it was written): redo the edit on a fresh copy and run propose. ${(ap.stderr || ap.stdout).trim().slice(0, 300)}`);
    edits = files.filter((f) => existsSync(join(d, f))).map((f) => ({ rel: f, data: readFileSync(join(d, f)), exec: f.endsWith('.sh') }));
  } finally { rmSync(d, { recursive: true, force: true }); }
  const code = openProposal({ id, title, why, edits });
  if (!dry) for (const f of [patch, note]) rmSync(f); // the pull request replaces them
  process.exit(code);
} else if (cmd === 'list') {
  const all = proposals(repo);
  if (all.error) console.log(`could not read the pull requests (${all.error})`);
  for (const p of all) console.log(p.legacy ? `${p.id}  old-flow patch, not a pull request yet: node scripts/quality/protected.mjs migrate ${p.id}` : `${p.id}  #${p.number}${p.draft ? ' DRAFT (selftest red)' : ''}  ${p.title}  ${p.url}`);
  if (!all.length && !all.error) console.log('no proposals waiting');
} else if (cmd === 'refresh-hooks') {
  // The installed guard is only ever replaced by the approved version: the one on origin/main, never "whatever the checkout holds".
  const baseId = G(['rev-parse', '--verify', '--quiet', `${B.ref}^{commit}`]).stdout.trim();
  if (!baseId) { console.error(`protected: no ${B.ref} here: fetch first`); process.exit(1); }
  const dir = join(hookHome, '.claude/hooks');
  mkdirSync(dir, { recursive: true });
  let changed = 0;
  for (const [name, src] of Object.entries(HOOKS)) {
    const r = G(['show', `${baseId}:${src}`]);
    if (r.status !== 0) { console.log(`refresh-hooks: ${src} is not on ${B.ref}; the installed copy stays`); continue; }
    const to = join(dir, name);
    if (!existsSync(to) || sha(readFileSync(to, 'utf8')) !== sha(r.stdout)) { writeFileSync(to, r.stdout); changed++; }
  }
  console.log(`refresh-hooks: ${changed} file(s) updated`);
} else die('usage: protected.mjs check|pr-check|propose|migrate|list|refresh-hooks');
