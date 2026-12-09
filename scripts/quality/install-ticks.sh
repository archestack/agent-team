#!/usr/bin/env bash
# Install (or reinstall) the launchd ticks that run the Archestack routines (replaces the app's scheduled tasks, 2026-11-19).
# gui/<uid> LaunchAgents, not crontab: `claude` needs the login session (Keychain). Rerun after a node/claude upgrade.
#   uninstall: launchctl bootout gui/$(id -u)/com.archestack.tick.<routine>; rm ~/Library/LaunchAgents/com.archestack.tick.<routine>.plist
set -euo pipefail
HQ="$(cd "$(dirname "$0")/../.." && pwd)"
CLAUDE_DIR="$(dirname "$(command -v claude)")"
NODE24="$(ls -d "$HOME"/.nvm/versions/node/v24* 2>/dev/null | sort -V | tail -1 || true)"
NODE_DIR="${NODE24:+$NODE24/bin}"; NODE_DIR="${NODE_DIR:-$(dirname "$(command -v node)")}"
STATE="$HOME/.local/state/archestack-hq/tick"
# Since 2026-11-27 one coordinator runs every routine (install-coordinator.sh reads the install_tick lines below as the routine table).
# Running this script is the rollback to one launchd tick per routine: the coordinator goes out first, so the two never both start sessions.
launchctl bootout "gui/$(id -u)/com.archestack.coordinator" 2>/dev/null || true
mkdir -p "$STATE" "$HOME/Library/LaunchAgents"

install_tick() { # routine, extra tick.mjs args...
  local routine="$1" label plist extra=""; shift
  label="com.archestack.tick.$routine"; plist="$HOME/Library/LaunchAgents/$label.plist"
  for a in "$@"; do extra="$extra<string>$a</string>"; done
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$NODE_DIR/node</string><string>$HQ/scripts/quality/tick.mjs</string><string>$routine</string>$extra</array>
  <key>StartInterval</key><integer>180</integer>
  <key>RunAtLoad</key><true/>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>$NODE_DIR:$CLAUDE_DIR:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StandardOutPath</key><string>$STATE/$routine.launchd.log</string>
  <key>StandardErrorPath</key><string>$STATE/$routine.launchd.log</string>
</dict></plist>
PLIST
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$plist"
  echo "installed $label (every 180 s). Log: $STATE/$routine.log"
}

# the owner 2026-12-09 (fewer sessions; the weekly cap ran out on day 4): slots only inside the daily budget window (08:00-20:00 UTC+7,
# hqdb dailySessions), since a slot outside it only waited for 08:00. Events (a redo, a failing probe, the owner's line, an assignment) still
# queue a job at once, and urgent ones start past the window. Shift: hourly at :07 from 08 to 19, up to 3 at once (the gate's MAX_SLOTS),
# killed after 170 min. Supervisor: twice a day; its precheck batches the runs (6, or the oldest 12 h). Sonnet for both (README "Model rule").
# A GO that repeats the last start unchanged starts nothing for 12 h (tick-lib unchangedSince).
install_tick archestack-autopilot-20m --minutes 7 --hours 8-20 --max-running 3 --timeout 170 --model sonnet
install_tick archestack-supervisor --at 07:50,19:50 --max-running 1 --timeout 60 --model sonnet
# Scout: weekly, no model unless there is measured pain to search for (tick.mjs scoutGate); read-only, reports into the state folder scout/.
install_tick archestack-scout --at 08:20 --max-running 1 --timeout 30 --model sonnet
# Studio (the owner 2026-11-23): three checks a day, GO only when QA'd main waits for prod, a feature is open or prod was not checked for 24 h
# (agent-team-gate.sh studio-gate); the lead's Studio assignments queue it at once. It ships code to prod, so Opus (README "Model rule").
install_tick archestack-studio --at 08:45,12:45,16:45 --max-running 1 --timeout 170 --model opus
echo "Disable the app's scheduled tasks archestack-autopilot-20m and archestack-supervisor so the two never run a routine at once."
