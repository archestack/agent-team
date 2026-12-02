#!/bin/bash
# Recreates the agent team's machine setup on this or a new laptop (agent-team/quality.md "Portability").
# Idempotent; safe to re-run.
#   1. the quality state folder (STOP, logs, STATUS.md)
#   2. the routine guard: a copy in ~/.claude/hooks and its own PreToolUse entry in ~/.claude/settings.json
#      (settings.json is backed up first; FN's routine-guard entry is never touched)
#   3. (routines are installed by install-ticks.sh, see agent-team/routines/README.md)
set -euo pipefail
R=$(cd "$(dirname "$0")/../.." && pwd)
STATE=${AGENT_TEAM_QUALITY:-$HOME/.local/state/archestack-hq/quality}
mkdir -p "$STATE" "$HOME/.claude/hooks"

# a copy, not a symlink: the shared checkout may sit on any branch. The guard imports its lib from the same folder; both are refreshed
# by `protected.mjs refresh-hooks` (only to the version on origin/main, the approved state). First install: just run this.
cp "$R/scripts/quality/guard.mjs" "$HOME/.claude/hooks/archestack-routine-guard.mjs"
cp "$R/scripts/quality/protected-lib.mjs" "$HOME/.claude/hooks/archestack-protected-lib.mjs"
S=$HOME/.claude/settings.json
if ! grep -q 'archestack-routine-guard.mjs' "$S" 2>/dev/null; then
  cp "$S" "$HOME/.claude/backups/settings.json.$(date +%Y%m%d-%H%M%S)" 2>/dev/null || { mkdir -p "$HOME/.claude/backups"; cp "$S" "$HOME/.claude/backups/settings.json.$(date +%Y%m%d-%H%M%S)"; }
  node -e '
    const fs = require("fs"); const f = process.argv[1]; const s = JSON.parse(fs.readFileSync(f, "utf8"));
    s.hooks ??= {}; s.hooks.PreToolUse ??= [];
    s.hooks.PreToolUse.push({ matcher: "Bash|Monitor|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|Agent|Task|mcp__.*",
      hooks: [{ type: "command", command: "node \"$HOME/.claude/hooks/archestack-routine-guard.mjs\"", timeout: 10 }] });
    fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n");' "$S"
  echo "guard: hook entry added to $S (backup in ~/.claude/backups/)"
else
  echo "guard: hook entry already in $S"
fi

echo "routines: run from launchd ticks, not the app: bash scripts/quality/install-ticks.sh (prompts are read from agent-team/routines/ in this repo)"
echo "setup: done (state in $STATE; touch $STATE/STOP to pause every Archestack routine)"
