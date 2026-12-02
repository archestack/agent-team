# agent-team

Run a small team of Claude Code agents on one Mac, around the clock, without paying for a model call just to decide whether there is work.

A coordinator ticks every 30 seconds with no model. It reads the job queue, the redo items, the inbox and a health probe, and starts a `claude -p` session only when a rule says there is something to do. Every tool call of that session goes through a `PreToolUse` guard. When it ends, a different agent reviews it. A self-test of about 2,000 lines pins the behaviour down.

This is the engine as it runs in production, synced from a private repo. It is not a drop-in package: the scripts expect a task board (`TASKS.md`), an inbox and routine prompts that live in that private repo. Read it, copy the parts you need, and adapt the paths.

## What is here

| File | What it does |
|---|---|
| `scripts/quality/coordinator.mjs` | The always-on loop (launchd). Plans each routine, turns events into jobs, hands finished runs to their reviewer, starts jobs by priority within per-routine caps, writes the board to SQLite. |
| `scripts/quality/queue.mjs` | The job queue in `hq.db` (`node:sqlite`). One queued job per routine: a second reason merges into it. One usage-limit state for every routine: the first session that hits the limit holds all starts until the reset, and its job goes back to the queue. |
| `scripts/quality/sessions.mjs` | Every session as a row, from queued to ended, with the task ids it touched and its conversation condensed from the transcript. |
| `scripts/quality/tick.mjs`, `tick-lib.mjs` | Starts one session for one job, after the routine's no-model gate answers GO, STOP, FULL or IDLE. Reaps finished sessions and records the last words of one that died without a report. |
| `scripts/quality/guard.mjs` | The `PreToolUse` hook. Writable paths per routine, protected files, dangerous commands (force push, `reset --hard`, merges without green checks, `curl \| sh`), web queries that carry a key, a path or a private name. Fails closed. |
| `scripts/quality/lead.mjs` | Judges each run by what it changed, not by what it reports. Finds what stays stuck across runs and assigns work to the next shift. |
| `scripts/quality/agents.mjs` | The registry: who builds, who reviews whom. A routine with no independent reviewer never starts. |
| `scripts/quality/protected.mjs`, `protected-lib.mjs` | Tier B files (the guard, the graders, the tick): an agent may change them only through a proposal pull request with every check green. |
| `scripts/quality/probe.mjs`, `watch.mjs` | Health probe and post-deploy watch. One outage is one job, however long it lasts. |
| `scripts/quality/quality.mjs`, `autograde.mjs`, `review.mjs`, `effectiveness.mjs` | Grading: redo items, lessons, measured bets that are kept or reverted on the numbers. |
| `scripts/quality/hq.mjs` | `hq status`, `hq flow`, `hq sessions`, `hq claim`: the whole board from the terminal. |
| `scripts/quality/selftest.mjs` | The test suite. Cases are only ever added. |
| `scripts/agent-team-gate.sh` | What a shift calls: slots, claims, the run log, reports. |

## Requirements

- macOS (launchd), Node 24 or later (`node:sqlite`), the `claude` CLI signed in.
- No npm dependencies for the engine itself. The UI checks use `playwright-core` when it is present.

## Try a piece

```bash
node scripts/quality/coordinator.mjs --once --dry   # plan every routine, start nothing
node scripts/quality/hq.mjs status                  # read the board
```

## Contributing

Issues are welcome. Code changes land upstream first and arrive here with the next sync, so a pull request is read, ported by hand and credited, then closed. See `AGENTS.md`.

## License

MIT
