#!/usr/bin/env bash
# Install the coordinator (the owner 2026-11-27): ONE gui/<uid> LaunchAgent keeping `coordinator.mjs --loop` alive (a no-model tick every 30 s;
# it exits when its own code changes and launchd starts the new code). It replaces the per-routine com.archestack.tick.<routine> jobs:
# they are booted out in the same second the coordinator goes in, so there is no gap and never two starters for one routine; their
# plists move to the tick state folder (retired-plists/). The routine table stays install-ticks.sh (its install_tick lines).
# gui/<uid>, not crontab: `claude` needs the login session. Rerun after a node or claude upgrade.
#   check:    node scripts/quality/coordinator.mjs --once --dry     (plans every routine, starts nothing)
#   rollback: bash scripts/quality/install-ticks.sh                 (boots the coordinator out, one tick per routine again)
#   --print   write nothing, print the plist (the selftest reads it)
# Runtime clone (2026-11-29): the loop runs from its own clone HQ_RUNTIME (default ~/dev/archestack-hq-runtime) that only it touches
# and keeps on origin/main (coordinator gitEvents fast-forwards it), never from the shared checkout HQ_WORKDIR, where sessions cut
# branches: a session left on an unmerged branch there made the live code an old copy. Sessions still start in HQ_WORKDIR (tick.mjs).
# A clone, not a worktree: git-archestack mounts the folder holding .git, and a worktree's gitdir lies outside it.
set -euo pipefail
HQ="${HQ_WORKDIR:-$HOME/dev/archestack-hq}"
RT="${HQ_RUNTIME:-$HOME/dev/archestack-hq-runtime}"
LABEL="com.archestack.coordinator"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE="$HOME/.local/state/archestack-hq/tick"
CLAUDE_BIN="$(command -v claude || true)"
NODE24="$(ls -d "$HOME"/.nvm/versions/node/v24* 2>/dev/null | sort -V | tail -1 || true)"
NODE_DIR="${NODE24:+$NODE24/bin}"; NODE_DIR="${NODE_DIR:-$(dirname "$(command -v node)")}"
plist() {
  cat <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE_DIR/node</string><string>$RT/scripts/quality/coordinator.mjs</string><string>--loop</string></array>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict><key>HQ_RUNTIME</key><string>$RT</string><key>HQ_WORKDIR</key><string>$HQ</string><key>PATH</key><string>$NODE_DIR:${CLAUDE_BIN:+$(dirname "$CLAUDE_BIN"):}$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StandardOutPath</key><string>$STATE/coordinator.launchd.log</string>
  <key>StandardErrorPath</key><string>$STATE/coordinator.launchd.log</string>
</dict></plist>
PL
}
if [ "${1:-}" = "--print" ]; then plist; exit 0; fi
# The coordinator's ticks spawn `claude`: without it on the PATH every start fails with no transcript.
[ -n "$CLAUDE_BIN" ] || { echo "install-coordinator: no claude on PATH; run it from a shell where claude works" >&2; exit 1; }
mkdir -p "$STATE/retired-plists" "$HOME/Library/LaunchAgents"
if [ ! -d "$RT/.git" ]; then
  (cd "$(dirname "$RT")" && git-archestack clone -q "$HQ" "$(basename "$RT")" </dev/null)
  (cd "$RT" && git-archestack remote set-url origin "$(cd "$HQ" && git-archestack remote get-url origin </dev/null)" </dev/null)
fi
(cd "$RT" && git-archestack fetch -q origin </dev/null && git-archestack checkout -q main </dev/null && git-archestack merge -q --ff-only origin/main </dev/null)
# gitignored files the loop reads from its root: the seat token and HQ_PAUSED (.env), playwright-core for the probe (node_modules)
for f in .env node_modules; do [ -e "$RT/$f" ] || ln -s "$HQ/$f" "$RT/$f"; done
plist > "$PLIST"
OLD=$(ls "$HOME/Library/LaunchAgents" | grep '^com\.archestack\.tick\..*\.plist$' || true)
for p in $OLD; do launchctl bootout "gui/$(id -u)/${p%.plist}" 2>/dev/null || true; done
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
for p in $OLD; do mv "$HOME/Library/LaunchAgents/$p" "$STATE/retired-plists/"; done
echo "installed $LABEL from $RT (always on, a tick every 30 s, no model). Retired: ${OLD:-none}. Log: $STATE/coordinator.log. Board: pnpm hq status"
