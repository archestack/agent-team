// The one place that says where the task board's rows come from (the owner 2026-12-02: the board moves from TASKS.md into the database).
// config/tasks.json `source`:
//   "file" (default, also when the config is absent: scratch roots, tests): the rows are in <root>/TASKS.md, as before.
//   "db": the rows live in the store (src/core/tasks-store.ts). Readers still get TASKS.md-shaped text: what is left of the file
//         (the protocol and the ranked queue) followed by the rows rendered from the store. The rendered rows are cached in one
//         file per machine and refreshed when older than `maxAgeMin`, so a reader costs no database call most of the time.
// Node builtins only: scripts import this on scratch exports with no node_modules.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function boardSource(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'config/tasks.json'), 'utf8')).source === 'db' ? 'db' : 'file';
  } catch {
    return 'file';
  }
}

export const boardCache = () => process.env.HQ_BOARD_FILE ?? join(homedir(), '.local/state/archestack-hq/board.md');

/** Runs `pnpm task:db <args>` (src/pipeline/task-db.ts) in `root` without pnpm. -> { ok, out, error? } */
export function taskDb(root, args) {
  // A fresh worktree has no node_modules yet (the gate reads the board before any install): take tsx from the nearest
  // checkout above it that has one.
  let tsx = null;
  for (let d = root; ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules/.bin/tsx'))) { tsx = join(d, 'node_modules/.bin/tsx'); break; }
    if (dirname(d) === d) break;
  }
  if (!tsx) return { ok: false, out: '', error: 'no tsx in this checkout or above it (run pnpm install)' };
  const r = spawnSync(tsx, ['--env-file-if-exists=.env', 'src/pipeline/task-db.ts', ...args], { cwd: root, encoding: 'utf8', timeout: 45_000 });
  const lines = String(r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n');
  // tsx prints the stack under the message: the line that starts with "Error:" is the reason, with the lines of a list under it
  const at = lines.findIndex((l) => /^Error: /.test(l));
  const why = at < 0 ? lines.join('\n').slice(-300) : [lines[at].replace(/^Error: /, ''), ...lines.slice(at + 1).filter((l) => l.startsWith('- '))].join('\n');
  return r.status === 0 ? { ok: true, out: String(r.stdout) } : { ok: false, out: String(r.stdout), error: why };
}

/** Renders the store's open rows into the cache (atomic: a reader never sees half a file). -> { ok, error? } */
export function refreshBoardCache(root, file = boardCache()) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  // Not readable (no key here, the store is down): the caller keeps the cached copy; every write to the store renews it.
  const r = taskDb(root, ['export', '--out', tmp]);
  if (!r.ok || !existsSync(tmp)) return { ok: false, error: r.error ?? 'nothing written' };
  renameSync(tmp, file);
  return { ok: true };
}

/**
 * The board as TASKS.md-shaped text. `fileText` lets a caller pass the TASKS.md it already read (the lead reads origin/main's).
 * In "db" mode a cache that cannot be refreshed is still used (with a line on stderr) while it exists: an old board beats none;
 * with no cache at all this throws, so a reader never takes "no rows" for "no work".
 */
export function boardText(root, { fileText, maxAgeMin = 10 } = {}) {
  const file = fileText ?? readFileSync(join(root, 'TASKS.md'), 'utf8');
  if (boardSource(root) === 'file') return file;
  const cache = boardCache();
  const age = existsSync(cache) ? (Date.now() - statSync(cache).mtimeMs) / 60e3 : Infinity;
  if (age > maxAgeMin && !process.env.QUALITY_OFFLINE) {
    const r = refreshBoardCache(root, cache);
    if (!r.ok) {
      if (!existsSync(cache)) throw new Error(`board: the store could not be read and there is no cached copy (${r.error})`);
      console.error(`board: using the cached rows from ${Math.round(age)} min ago, the store could not be read (${r.error})`);
    }
  }
  if (!existsSync(cache)) throw new Error('board: no cached copy of the rows (offline and never read)');
  return `${file.replace(/\n*$/, '\n')}\n${readFileSync(cache, 'utf8')}`;
}
