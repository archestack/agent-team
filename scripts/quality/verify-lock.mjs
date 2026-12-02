#!/usr/bin/env node
// One heavy check at a time on this Mac: `pnpm test`, `pnpm lint` and `pnpm quality:selftest` run through here.
// Up to four routine sessions run at once, and the another team's routines test on the same machine; their
// lesson of 2026-11-23 (overlapping test runs pushed suites past their timeouts and a session died inside
// verify) is why the lock path is the one their wrapper uses, so both teams wait on each other.
//
//   node scripts/quality/verify-lock.mjs [--timeout-min 30] -- <command> [args...]
//
// An atomic mkdir is the lock; owner.json inside names the holder (pid, cwd, cmd, at). A lock whose holder
// process is gone, or that is older than STALE_MIN, is taken over. The waiting run says who it waits on.
// No lock in time: exit 75 and the command does not run. In CI (one job per runner) and inside a command that
// already holds the lock, the command runs unlocked.
/* global setTimeout */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendJsonl } from './lib.mjs';

const LOCK = process.env.HQ_VERIFY_LOCK || join(homedir(), '.cache', 'hq-verify.lock');
const POLL = Number(process.env.HQ_VERIFY_LOCK_POLL_MS || 5000);
const STALE_MIN = Number(process.env.HQ_VERIFY_LOCK_STALE_MIN || 60);

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) {
  console.error('usage: verify-lock.mjs [--timeout-min N] -- <command> [args...]');
  process.exit(2);
}
const cmd = argv.slice(sep + 1);
const ti = argv.indexOf('--timeout-min');
const timeoutMs = (ti >= 0 && ti < sep ? Number(argv[ti + 1]) : 30) * 60_000;
// A locked script that calls another locked script must not wait on itself.
const locked = !process.env.CI && !process.env.HQ_VERIFY_LOCK_HELD && LOCK !== 'off';

const log = (rec) => {
  try {
    appendJsonl('verify-lock.jsonl', { cwd: process.cwd(), cmd: cmd.join(' '), ...rec });
  } catch {
    /* logging never blocks a check */
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const holder = () => {
  try {
    return JSON.parse(readFileSync(join(LOCK, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
};

function tryLock() {
  try {
    mkdirSync(dirname(LOCK), { recursive: true });
    mkdirSync(LOCK);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const h = holder();
    // No owner file yet: the holder is between mkdir and write; give it a poll.
    if (h && (!alive(h.pid) || Date.now() - Date.parse(h.at) > STALE_MIN * 60_000)) {
      rmSync(LOCK, { recursive: true, force: true });
      log({ event: 'stale-tacompany-accounter', holder: h });
      return tryLock();
    }
    return false;
  }
  writeFileSync(join(LOCK, 'owner.json'), JSON.stringify({ pid: process.pid, cwd: process.cwd(), cmd: cmd.join(' '), at: new Date().toISOString() }));
  return true;
}

const start = Date.now();
let said = false;
while (locked && !tryLock()) {
  // The holder writes owner.json right after its mkdir: name it only once the file is there (or a second later).
  const h = said ? null : holder();
  if (!said && (h || Date.now() - start > 1000)) {
    console.error(`verify-lock: waiting for the machine test lock (held by pid ${h?.pid ?? '?'} since ${h?.at ?? '?'}: ${h?.cmd ?? '?'} in ${h?.cwd ?? '?'})`);
    said = true;
  }
  if (Date.now() - start > timeoutMs) {
    console.error(`verify-lock: no lock after ${Math.round((Date.now() - start) / 1000)} s; not running ${cmd.join(' ')}`);
    log({ event: 'timeout', waitedMs: Date.now() - start, holder: holder() });
    process.exit(75);
  }
  await new Promise((r) => setTimeout(r, POLL));
}
const waited = Date.now() - start;

const release = () => {
  if (locked && holder()?.pid === process.pid) rmSync(LOCK, { recursive: true, force: true });
};
const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: { ...process.env, HQ_VERIFY_LOCK_HELD: '1' } });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('error', (e) => {
  console.error(`verify-lock: ${e.message}`);
  release();
  process.exit(127);
});
child.on('close', (code) => {
  release();
  if (said) log({ event: 'waited', waitedMs: waited, ranMs: Date.now() - start - waited, code });
  process.exit(code ?? 1);
});
