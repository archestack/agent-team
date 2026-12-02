# agent-team

**Run a team of Claude Code agents on one Mac, around the clock, and pay for a model only when there is work.**

A coordinator with no model ticks every 30 seconds. It reads the queue, the redo items, the inbox and a health probe, and starts a `claude -p` session only when a rule finds a reason. Every tool call of that session passes a `PreToolUse` guard that fails closed. A different agent reviews every finished run, and a miss goes back to its builder, who clears it first. A self-test of more than 2,000 lines pins the behaviour down.

![Agents flow](docs/screenshots/flow.png)

This is the engine as it runs in production, synced from a private repo. It is a reference, not a package: the scripts expect a task board (`TASKS.md`), an inbox and routine prompts that stay private. Read it, take the parts you need, and adapt the paths.

## Features

| | What it does | Where |
|---|---|---|
| **No-model coordinator** | One launchd job, a tick every 30 s: plans each routine, turns events (a redo item, a failing probe, an inbox line, a lead assignment) into jobs, starts them by priority within per-routine caps. Idle hours cost no tokens. | `scripts/quality/coordinator.mjs` |
| **One job queue** | SQLite through `node:sqlite`, no dependency. A second reason joins the routine's queued job instead of opening a second session; work of another area stays its own job. | `scripts/quality/queue.mjs` |
| **One usage-limit state** | The first session that ends on the limit message holds every start until the reset, and its job goes back to the queue. No session is started just to learn the seat is full. | `scripts/quality/queue.mjs` |
| **No-model gates** | Before a model starts, the routine's own gate answers GO, STOP, FULL or IDLE. A job owed only to the clock starts nothing when there is nothing to move. | `scripts/quality/tick.mjs`, `scripts/agent-team-gate.sh` |
| **Guard hook** | `PreToolUse` on every Bash, Edit, Write, web and connector call: writable paths per routine, protected files, force push, `reset --hard`, merges without green checks, `curl \| sh`, web queries that carry a key, a home path or a private name. Fails closed. | `scripts/quality/guard.mjs` |
| **Independent review** | The registry names a reviewer for every builder; a routine with no independent reviewer never starts. Finished runs gather until the reviewer has a batch worth a session. | `scripts/quality/agents.mjs` |
| **Redo queue** | A miss becomes a redo item, keyed to its builder, done first on the next run. A severe one jumps the queue. | `scripts/quality/quality.mjs` |
| **Outcome lead** | Judges each run by what it changed, not what it reported. Reads what stays stuck across runs (no-op streaks, a blocker cited again, green PRs nobody merges) and starts one lead session only when those signals change. | `scripts/quality/lead.mjs` |
| **Sessions store** | Every session is a row from the moment it is owed: status, the task and redo ids it touched, its conversation condensed from the transcript. `hq sessions`, `hq session <id>`. | `scripts/quality/sessions.mjs` |
| **Last words** | A session that ends without its report leaves its last text in the run log, so the next one starts from its findings, not from nothing. | `scripts/quality/coordinator.mjs` |
| **Health probe and watches** | One outage is one job, however long it lasts. After a deploy, checks at +1 h and +24 h; a finding is a redo item. | `scripts/quality/probe.mjs`, `scripts/quality/watch.mjs` |
| **Fenced self-improvement** | Agents may change how they work (procedures, scripts), never the fences or the grader. A protected change is a proposal pull request with every check green; a drift check compares the installed fences with the approved branch every hour. | `scripts/quality/protected.mjs` |
| **Measured bets** | A change to the team states its metric; after 7 days the numbers keep it or revert it. | `scripts/quality/quality.mjs`, `scripts/quality/effectiveness.mjs` |
| **Board in the terminal** | `hq status`: what runs, what waits and why, claims, channel health, what needs attention. `hq flow`: the agents by stage. | `scripts/quality/hq.mjs` |

## How it works

```
  git (inbox, answers)   GitHub   runners   health probe   redo queue   run log
          │                │        │            │              │           │
          └────────────────┴────────┴─────┬──────┴──────────────┴───────────┘
                                          │  read every tick, no model
                                          ▼
                             ┌──────────────────────────┐
                             │  coordinator (30 s)      │  events → jobs, priority 0..3
                             │  queue + usage limit     │  one queued job per routine
                             └────────────┬─────────────┘
                                          │  tick.mjs --job
                                          ▼
                             ┌──────────────────────────┐
                             │  gate (no model)         │──► STOP / FULL / IDLE: one log line, no session
                             └────────────┬─────────────┘
                                          │  GO
                                          ▼
                             ┌──────────────────────────┐  every tool call  ┌──────────────────┐
                             │  claude -p session       │ ─────────────────►│  guard hook      │
                             │  prompt + gate output    │ ◄── allow / deny ─│  (fails closed)  │
                             └────────────┬─────────────┘                   └──────────────────┘
                                          │  run report, transcript → sessions store
                                          ▼
                             ┌──────────────────────────┐
                             │  reviewer (another agent)│──► pass
                             │  batch of finished runs  │──► miss → redo item → its builder, first
                             └────────────┬─────────────┘
                                          ▼
                             ┌──────────────────────────┐
                             │  lead + 12 h review      │  outcome per run, stuck signals,
                             │                          │  bets kept or reverted on the numbers
                             └──────────────────────────┘
```

The loop in one line: **read** (no model) → **decide** (rules) → **gate** (no model) → **act** (inside the guard) → **review** (a different agent) → **redo** (the builder, first) → **measure** (keep or revert).

## Screenshots

The web board this engine feeds, with demo data.

| Sessions | A session's conversation |
|---|---|
| ![Sessions](docs/screenshots/sessions.png) | ![Session drawer](docs/screenshots/session-drawer.png) |

| Agents flow, dark |
|---|
| ![Agents flow, dark](docs/screenshots/flow-dark.png) |

The board itself (a Cloudflare Worker) is not in this repo. The coordinator sends it two JSON documents: the agents flow with the latest 60 sessions (`POST /api/agents`, about 20 KB), and each finished session's conversation once (`POST /api/session`, key-shaped strings masked before they leave the machine). Any page that reads those two shapes can draw the same views.

## Safety

The fences sit outside the agents, and no agent may edit them:

| Layer | What it stops |
|---|---|
| Guard hook (fails closed) | writes outside a routine's paths; edits to the guard, the graders, the tick and their imports; force push, `reset --hard`, merges of protected changes without green checks, `curl \| sh`; web queries carrying an address, a key, a home path or a private name |
| Independent review | a builder grading its own work: the registry refuses it, and a QA session never builds |
| Proposal pull requests | a protected change outside a reviewed branch; a proposal that removes a safety line or a self-test case stays with the owner |
| Drift check | an installed fence that differs from the approved branch: an alert file and a notification within the hour |
| Append-only self-test | a case removed to make a change pass |
| Holds | the usage limit, a full seat window, per-routine caps, per-session timeouts, a `STOP` file |
| Claims | two sessions on the same task, PR or thread |

The guard is a tripwire, not a sandbox. An agent with a shell can still build its way around a pattern, and the agents run as the same user as the owner. The layers together, plus least-privilege tokens and the drift alert, are what make it safe enough to leave running.

## Repository layout

```
agent-team/
├── scripts/
│   ├── agent-team-gate.sh       what a shift calls: slots, claims, the run log, reports, the precheck gate
│   ├── agent-team-due.mjs       which recurring duty is due now
│   ├── agent-team-pace.mjs      the seat's usage windows, measured
│   ├── usage-lib.mjs            tokens per session from the transcripts
│   └── quality/
│       ├── coordinator.mjs        the always-on loop
│       ├── queue.mjs              jobs and the one usage-limit state
│       ├── sessions.mjs           every session, its tasks and conversation
│       ├── tick.mjs, tick-lib.mjs one session for one job, after its gate
│       ├── guard.mjs              the PreToolUse hook
│       ├── agents.mjs             who builds, who reviews whom
│       ├── lead.mjs               outcomes, stuck signals, assignments
│       ├── quality.mjs, autograde.mjs, review.mjs, effectiveness.mjs   grading and bets
│       ├── protected.mjs, protected-lib.mjs   proposal PRs and the drift check
│       ├── probe.mjs, watch.mjs   health probe and post-deploy watches
│       ├── board.mjs, hqdb.mjs, hq.mjs   the board in SQLite and the CLI
│       ├── install-coordinator.sh, install-ticks.sh   launchd install and rollback
│       └── selftest.mjs           the test suite (cases are only added)
└── docs/screenshots/
```

## Requirements

- macOS (launchd). Node 24 or later (`node:sqlite`). The `claude` CLI signed in.
- No npm dependencies for the engine. The UI checks use `playwright-core` when it is installed.

## Try a piece

```bash
node scripts/quality/coordinator.mjs --once --dry   # plan every routine, start nothing
node scripts/quality/hq.mjs status                  # the board in the terminal
node scripts/quality/hq.mjs sessions 20             # the latest sessions
```

## Contributing

Issues are welcome. Code lands upstream first and arrives here with the next sync, so a pull request is read, ported by hand with credit, and closed. See [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
