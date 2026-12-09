#!/bin/bash
# Agent-team gate (agent-team/shift.md). Shifts may overlap (the owner 2026-10-15), so each one gets a slot
# and its own git worktree; the shared checkout is never switched. One plain command per step, so an
# unattended shift never stops on a permission check.
#   supervise        → the supervisor routine's opening call: precheck, then selftest, autograde and its procedure
#   precheck         → the routine's first call, no model needed: "STOP" | "FULL" | "GO" followed by main's shift.md
#   acquire          → "OK slot=N hour=HH wt=<path>" (worktree detached at origin/main) | "FULL"
#   release N        → removes slot N's worktree, frees the slot and sweeps idle pushed agent-* worktrees
#   claim KEY [NOTE] → "CLAIMED KEY" | "TAKEN KEY" (an inbox item, a task id: one shift per item);
#                      NOTE says what you are doing, for the other shifts to read
#   start [WEEKLY% RESETS_AT 5H%] → opens a shift in one call: acquire, pace, status, log, duty take, inbox, the owner's answers, role, rules
#   studio N         → a worktree of archestack/studio for slot N at origin/main, for a harness feature (shift.md 2e2; the owner 2026-11-23
#                      gave shifts the related repos back after the 11-16 archestack.com-only rule); release N removes it
#   studio-gate      → the Studio routine's no-model gate (the owner 2026-11-23, routines/archestack-studio.md): "GO …" | "IDLE …"
#   lead-gate        → the lead routine's no-model gate (the owner 2026-11-28, agent-team/lead.md): "IDLE lead: no signal" | "GO lead …",
#                      then the brief (scripts/quality/lead.mjs brief) and the playbook, from its own worktree at origin/main
#   status           → running shifts, every live claim with its note and the open hq PRs: what the team is doing now
#   unclaim KEY      → frees KEY early (a coordinator job's claims end with the job; a hand session's expire after 6 h)
#   inbox            → open inbox lines on origin/main with their claim state: "<key> <free|taken> <line>"
#   report WHO ITEM DID [LINK...] → one line in the run log (outside git, so the repo does not grow per run);
#                      LINKs: the PR, then each page to check the work on (live URL, run, other repo's PR),
#                      mirrored as a comment on the day's "[Agent-Team] Run log YYYY-MM-DD" issue in hq (read it on the phone)
#   log [N]          → the newest N run-log lines (default 10), newest last
#   deploy           → after merging a change the site shows: dispatches refresh.yml site_only (force past the
#                      4 h skip) unless a run already covers main's head (waiting to build, building it or
#                      published it: deploy-cover.mjs), prints the run id to watch (the owner OK 2026-11-12)
REPO=$HOME/dev/archestack-hq
# playwright-core for watch.mjs / check-ui.mjs / the selftest, which run before a fresh worktree has node_modules: the main
# checkout's copy sits at node_modules/playwright-core or, with pnpm's layout, only under node_modules/.pnpm (R-20261122-19).
PW_CORE_DIR=${PW_CORE_DIR:-$REPO/node_modules/playwright-core}
if [ ! -f "$PW_CORE_DIR/index.mjs" ]; then
  for d in "$REPO"/node_modules/.pnpm/playwright-core@*/node_modules/playwright-core; do
    [ -f "$d/index.mjs" ] && PW_CORE_DIR=$d
  done
fi
export PW_CORE_DIR
MAX_SLOTS=3        # shifts at once: bounds the Claude seat, CPU and GitHub calls
SLOT_STALE_MIN=180 # a slot older than this belongs to a dead shift
CLAIM_STALE_MIN=360
LOCKS=${AGENT_TEAM_LOCKS:-/tmp/archestack-agent-team}
QSTATE=${AGENT_TEAM_QUALITY:-$HOME/.local/state/archestack-hq/quality} # quality loop state (agent-team/quality.md); a STOP file there pauses every routine
GATE_DIR=$(cd "$(dirname "$0")" 2>/dev/null && pwd)
[ -f "$GATE_DIR/quality/quality.mjs" ] || GATE_DIR=${HQ_RUNTIME:-$HOME/dev/archestack-hq}/scripts # piped from origin/main: the runtime clone (always main) when the coordinator set it
RUNLOG=${AGENT_TEAM_RUNLOG:-$HOME/.local/state/archestack-hq/run-log.tsv} # date, who, item, did, link; replaces the TASKS.md Progress log

# A run that reports "Advanced: none" for the same blocker as the run before it re-probed instead of working
# (the owner 2026-11-22: on 11-21, 13 runs in a row waited on one Tier B merge). Prints the earlier line when it repeats.
idle_reason() { printf '%s' "$1" | tr 'A-Z' 'a-z' | grep -Eo 'advanced:[[:space:]]*none,?[[:space:]]*.*' | sed -E 's/^advanced:[[:space:]]*none,?[[:space:]]*//' |
  tr -c 'a-z0-9\n' ' ' | tr -s ' ' | sed 's/^ //' | cut -d' ' -f1-5; }
repeat_idle() {
  local now prev line
  now=$(idle_reason "$1"); [ -n "$now" ] || return 1
  printf '%s' "$1" | grep -Eiq 'tried:[^;]+;[^;]+;' && return 1 # three items tried and named: an honest idle run
  line=$(tail -1 "$RUNLOG" 2>/dev/null | cut -f4); prev=$(idle_reason "$line")
  [ -n "$prev" ] && [ "$prev" = "$now" ] && { printf '%s' "$line" | cut -c1-200; return 0; }
  return 1
}
stale() { [ -n "$(find "$1" -maxdepth 0 -mmin +"$2" 2>/dev/null)" ]; }
# a slot or claim a coordinator job owns (its `job` file) lives exactly as long as that job: the coordinator removes it when the job ends
# (the owner 2026-11-29: no 6-hour guess). Only a lock with no job (a session the owner started by hand) still expires by age.
dead() { [ -f "$1/job" ] && return 1; stale "$1" "$2"; }
own() { [ -n "$ARCHESTACK_JOB" ] && echo "$ARCHESTACK_JOB" >"$1/job"; return 0; }
# The slot whose worktree holds this copy of the gate. Read from the script's real folder, not from "$0": a shift that has cd'ed into its
# worktree calls `bash scripts/agent-team-gate.sh ...`, and from that relative path every claim was written with no slot (2026-11-27: 70
# claims, none freed by `release N`, each held 6 h) and every report lost its slot's run id.
self_slot() { echo "$GATE_DIR/" | sed -nE 's#.*/shift-([0-9]+)/scripts/.*#\1#p'; }

mkdir -p "$LOCKS" "$QSTATE"
[ -n "$GATE_TEST" ] || cd "$REPO" || exit 1
if [ -f "$QSTATE/STOP" ]; then
  case "$1" in start | precheck | claim | deploy | acquire | studio | studio-gate | lead-gate)
    printf '{"at":"%s","routine":"shift","decision":"STOP"}\n' "$(date -u +%FT%TZ)" >>"$QSTATE/prechecks.jsonl"
    echo "STOP: $QSTATE/STOP exists, every Archestack routine is paused (delete it to resume)"
    exit 0 ;;
  esac
fi
# HQ_PAUSED=true (the owner 2026-11-24): one switch pauses all of HQ, manual shifts too. This process's env wins, else $REPO/.env;
# `pnpm hq:pause on|off` sets it with the repo variable the scheduled workflows read.
hq_paused=${HQ_PAUSED-$(sed -n 's/^HQ_PAUSED=["'"'"']\{0,1\}\([A-Za-z0-9]*\).*/\1/p' "$REPO/.env" 2>/dev/null | tail -1)}
case "$(printf '%s' "$hq_paused" | tr 'A-Z' 'a-z')" in true | 1 | on | yes)
  case "$1" in start | precheck | claim | deploy | acquire | studio | studio-gate | supervise)
    echo "STOP: HQ_PAUSED=$hq_paused, all of HQ is paused (pnpm hq:pause off to resume)"
    exit 0 ;;
  esac ;;
esac
# "REST seat limit: …" while the newest tick session log is the seat's limit message and its reset has not passed, else "GO …".
# Run from origin/main's copy (the tick pipes this script in and the shared checkout lags), like the shift.md read in precheck.
seat_limit() {
  local runs=${TICK_RUNS:-$HOME/.local/state/archestack-hq/tick/runs}
  if [ -n "$GATE_TEST" ]; then
    node "$GATE_DIR/agent-team-pace.mjs" --limit-log "$runs" 2>/dev/null
  else
    git-archestack show origin/main:scripts/agent-team-pace.mjs </dev/null 2>/dev/null | node - --limit-log "$runs" 2>/dev/null
  fi
}

# live (not stale) slots and their ages in minutes, for precheck and its audit
live_slots() {
  local s ages=""
  for s in "$LOCKS"/slot-*; do
    [ -d "$s" ] || continue
    dead "$s" "$SLOT_STALE_MIN" && continue
    m=$(stat -c %Y "$s" 2>/dev/null) || m=$(stat -f %m "$s") # GNU (CI box) or BSD (the Mac)
    ages="$ages$(( ($(date +%s) - m) / 60 )),"
  done
  echo "${ages%,}"
}

# The scripts need Node >= 24 (package.json engines). A scheduled session can inherit an older nvm default
# (2026-11-12: node 14 first on PATH, the duty step crashed on node:timers/promises and the shift skipped it).
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)
if [ "${node_major:-0}" -lt 24 ]; then
  for d in $(ls -d "$HOME"/.nvm/versions/node/v2[4-9]* 2>/dev/null | sort -V -r); do PATH="$d/bin:$PATH"; break; done
  export PATH
  node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)
  [ "${node_major:-0}" -ge 24 ] || { echo "STOP: node >= 24 not found (have ${node_major:-none}); install it with nvm" >&2; exit 1; }
fi

wt_of() { echo "$REPO/.claude/worktrees/shift-$1"; }
# token-cost 2026-11-30: a job whose every reason names its own work (a duty, a board row, an assignment, a redo, a probe failure) never
# acts on the pick-your-work sections of the start output (open PRs not green, high/urgent rows, inbox, the owner's answers: about 330 tokens).
# A job with a slot, qa, inbox or any other reason still gets them.
job_names_work() {
  [ -n "$HQ_JOB_REASON" ] || return 1
  printf '%s\n' "$HQ_JOB_REASON" | tr '+' '\n' | sed 's/^ *//' | grep -qvE '^(duty|row|assignment|redo|redo-severe|probe-fail) ' && return 1
  return 0
}
STUDIO=$HOME/dev/archestack-studio
swt_of() { echo "$STUDIO/.claude/worktrees/shift-$1"; }

# gh-archestack with a hard 30 s cap (macOS has no timeout(1)); a cloud miss never fails the shift
gh_capped() { perl -e 'alarm 30; exec @ARGV' gh-archestack "$@" </dev/null 2>/dev/null; }

# The day's run-log issue number: found by title, else opened (yesterday's closed); a lock stops two shifts opening twins
# a report's DID must carry the line EXPECTATIONS.md asks for: ids (E2 or E2, E3) or "none, <reason>"
ADV_RE='Advanced:[[:space:]]*(E[0-9]+([[:space:]]*,[[:space:]]*E[0-9]+)*|none,?[[:space:]]+[^[:space:]]{3,})'

day_issue() {
  local title="[Agent-Team] Run log $(date +%Y-%m-%d)" n old
  n=$(gh_capped issue list -R your-org/ops --state open --search "\"$title\" in:title" --json number,title -q ".[] | select(.title == \"$title\") | .number" | head -1)
  [ -n "$n" ] && { echo "$n"; return; }
  stale "$LOCKS/day-issue" 2 && rmdir "$LOCKS/day-issue"
  mkdir "$LOCKS/day-issue" 2>/dev/null || { sleep 5; day_issue_found "$title"; return; }
  for old in $(gh_capped issue list -R your-org/ops --state open --search '"Run log" in:title' --json number,title -q '.[] | select(.title | startswith("[Agent-Team] Run log 20")) | .number'); do
    gh_capped issue close "$old" -R your-org/ops >/dev/null
  done
  gh_capped issue create -R your-org/ops --title "$title" --body "One comment per agent run (time, who, item, what was done, link). Local copy: pnpm shifts." | grep -o '[0-9]*$'
  rmdir "$LOCKS/day-issue"
}
day_issue_found() {
  gh_capped issue list -R your-org/ops --state open --search "\"$1\" in:title" --json number,title -q ".[] | select(.title == \"$1\") | .number" | head -1
}

# A shift the budget guard stopped before its commit left the work only in its worktree, and the next
# acquire removed it with --force (T-400 part (a), 7 passing cases, lost 2026-12-03). Never drop work:
# commit what is uncommitted (tracked changes + untracked files minus .env, images and logs) and push it,
# with any unpushed commit, to wip/<slot>-<stamp>; the line in $QSTATE/wip-saved.log says where.
save_wip() {
  local wt=$1 repo=$2 br files
  [ -e "$wt/.git" ] || return 0
  (cd "$repo" || exit 0
    dirty=$(git-archestack -C "$wt" status --porcelain </dev/null 2>/dev/null)
    ahead=$(git-archestack -C "$wt" rev-list --count HEAD --not --remotes </dev/null 2>/dev/null || echo 0)
    [ -z "$dirty" ] && [ "${ahead:-0}" = 0 ] && exit 0
    br="wip/$(basename "$wt")-$(date -u +%m%dT%H%M)"
    if [ -n "$dirty" ]; then
      git-archestack -C "$wt" add --update </dev/null >/dev/null 2>&1
      files=$(git-archestack -C "$wt" ls-files --others --exclude-standard </dev/null 2>/dev/null \
        | grep -vE '(^|/)\.env|\.(png|jpe?g|log)$' || true)
      [ -n "$files" ] && printf '%s\n' "$files" | tr '\n' '\0' | xargs -0 git-archestack -C "$wt" add -- >/dev/null 2>&1
      git-archestack -C "$wt" commit -q --no-verify -m "wip: unfinished work saved before the slot worktree was dropped" </dev/null >/dev/null 2>&1
    fi
    if git-archestack -C "$wt" push -q origin "HEAD:refs/heads/$br" </dev/null >/dev/null 2>&1; then
      printf '%s %s %s\n' "$(date -u +%FT%TZ)" "$br" "$(git-archestack -C "$wt" log -1 --format=%h </dev/null 2>/dev/null)" >>"$QSTATE/wip-saved.log"
      echo "SAVED unfinished work of $wt to $br" >&2
    fi)
}

drop_worktree() {
  local wt
  wt=$(wt_of "$1")
  save_wip "$wt" "$REPO"
  [ -d "$wt" ] && git-archestack worktree remove --force "$wt" </dev/null >/dev/null 2>&1
  rm -rf "$wt"
  git-archestack worktree prune </dev/null >/dev/null 2>&1
  # The slot's Studio worktree, if the shift opened one; the wrapper mounts the repo of the current directory.
  wt=$(swt_of "$1")
  save_wip "$wt" "$STUDIO"
  [ -d "$wt" ] && (cd "$STUDIO" && git-archestack worktree remove --force "$wt" </dev/null >/dev/null 2>&1)
  rm -rf "$wt"
}

acquire_slot() {
  local n lock
  for n in $(seq 1 "$MAX_SLOTS"); do
    lock="$LOCKS/slot-$n"
    if dead "$lock" "$SLOT_STALE_MIN"; then
      drop_worktree "$n"
      rm -rf "$lock"
    fi
    if mkdir "$lock" 2>/dev/null; then
      own "$lock"
      drop_worktree "$n"
      git-archestack fetch -q origin </dev/null
      git-archestack worktree add -q --detach "$(wt_of "$n")" origin/main </dev/null >/dev/null 2>&1 \
        || { rmdir "$lock"; echo "FULL (worktree add failed)"; return 0; }
      # Gitignored .env is not in a fresh worktree: without it money/caps/kpi read empty ledgers.
      [ -f "$REPO/.env" ] && ln -s "$REPO/.env" "$(wt_of "$n")/.env"
      echo "OK slot=$n hour=$(date +%H) wt=$(wt_of "$n")"
      return 0
    fi
  done
  echo FULL
}
# Agent-tool worktrees (.claude/worktrees/agent-*) outlive their subagent once it commits (5 GB by 2026-11-01).
# Drop the ones with no uncommitted change, nothing unpushed and no file touched for SLOT_STALE_MIN.
sweep_agent_worktrees() {
  local repo wt
  for repo in "$REPO" "$STUDIO"; do
    for wt in "$repo"/.claude/worktrees/agent-*; do
      [ -d "$wt" ] || continue
      [ -n "$(find "$wt" -name node_modules -prune -o -mmin -"$SLOT_STALE_MIN" -print 2>/dev/null | head -1)" ] && continue
      (cd "$repo" \
        && [ -z "$(git-archestack -C "$wt" status --porcelain </dev/null 2>/dev/null)" ] \
        && [ "$(git-archestack -C "$wt" rev-list --count HEAD --not --remotes </dev/null 2>/dev/null)" = 0 ] \
        && git-archestack worktree remove --force "$wt" </dev/null >/dev/null 2>&1)
    done
    (cd "$repo" && git-archestack worktree prune </dev/null >/dev/null 2>&1)
  done
}

release_slot() {
  local c
  for c in "$LOCKS"/claim-*; do
    [ "$(cat "$c/slot" 2>/dev/null)" = "$1" ] && rm -rf "$c"
  done
  drop_worktree "$1"
  rm -rf "$LOCKS/slot-$1"
  sweep_agent_worktrees
}

case "$1" in
  precheck)
    # The routine's first call (the owner 2026-11-12: a no-work tick ends in about two calls). Main's shift.md is
    # printed only when a slot is free, so a FULL tick never pays for reading it.
    ages=$(live_slots)
    n=$(echo "$ages" | tr ',' '\n' | grep -c .)
    # the seat's own "You've hit your weekly limit · resets …" in the newest session log: a new session would only print it (R-20261123-8)
    lim=$(seat_limit)
    case "$lim" in REST*)
      printf '{"at":"%s","routine":"shift","decision":"STOP","reason":"%s"}\n' "$(date -u +%FT%TZ)" "seat limit" >>"$QSTATE/prechecks.jsonl"
      echo "STOP ${lim#REST }"
      exit 0 ;;
    esac
    if [ "$n" -ge "$MAX_SLOTS" ]; then
      printf '{"at":"%s","routine":"shift","decision":"FULL","slot_ages":"%s"}\n' "$(date -u +%FT%TZ)" "$ages" >>"$QSTATE/prechecks.jsonl"
      echo "FULL ($n shifts running, ages $ages min)"
      exit 0
    fi
    # A job owed for a slot alone (the coordinator passes HQ_JOB_REASON) starts a session only with something to do: an assignment of the
    # lead's, a due duty, a high row that can move, an open redo item, inbox line or answer (the owner 2026-11-28: 39% of a week's runs ended
    # "Advanced: none"). lead.mjs decides with no model; no answer is IDLE, and a session the owner opens by hand has no reason and opens as before.
    # The no-model checks a shift's start ran (post-deploy watches, the live sweep) still run here: a finding is a redo item, which starts a shift.
    if [ -n "$HQ_JOB_REASON" ] && [ -f "$GATE_DIR/quality/lead.mjs" ]; then
      act=$(perl -e 'alarm 120; exec @ARGV' node "$GATE_DIR/quality/lead.mjs" actionable --reason "$HQ_JOB_REASON" 2>/dev/null)
      # fail closed (the owner 2026-11-29): no answer from the work check starts no session; an event job starts only for the work it names
      case "$act" in GO* | IDLE*) ;; *) act="IDLE the work check gave no answer: no session" ;; esac
      case "$act" in IDLE*)
        if [ -z "$GATE_TEST" ]; then
          perl -e 'alarm 150; exec @ARGV' node "$GATE_DIR/quality/watch.mjs" due >/dev/null 2>&1
          perl -e 'alarm 180; exec @ARGV' node "$GATE_DIR/quality/check-ui.mjs" --live --if-due >/dev/null 2>&1
        fi
        printf '{"at":"%s","routine":"shift","decision":"IDLE","reason":"%s"}\n' "$(date -u +%FT%TZ)" "nothing actionable" >>"$QSTATE/prechecks.jsonl"
        echo "$act"
        exit 0 ;;
      esac
    fi
    # reason + why: lead.mjs gateLeaks pairs a slot-only GO with the run it started; GO on a reason that then moved nothing is the gate's miss
    clean() { printf '%s' "$1" | tr -d '"\\' | tr '\n\t' '  ' | cut -c1-160; }
    printf '{"at":"%s","routine":"shift","decision":"GO","slot_ages":"%s","reason":"%s","why":"%s"}\n' "$(date -u +%FT%TZ)" "$ages" "$(clean "$HQ_JOB_REASON")" "$(clean "${act#GO }")" >>"$QSTATE/prechecks.jsonl"
    # the work the check bound rides on the verdict line: tick.mjs fingerprints it to skip a start that repeats the last one unchanged
    echo "GO ($n of $MAX_SLOTS slots taken)${act:+ · ${act#GO }}"
    [ -n "$GATE_TEST" ] || git-archestack show origin/main:agent-team/shift.md </dev/null
    ;;
  acquire)
    acquire_slot
    ;;
  supervise)
    # The supervisor routine's one opening call (agent-team/supervisor.md): its own worktree at fresh origin/main
    # (never a shift slot), the precheck, and on JOBS everything the grading needs, computed without a model.
    swt="$REPO/.claude/worktrees/supervisor"
    git-archestack fetch -q origin </dev/null
    # A worktree has a .git file. A folder without one (its files removed by a cleanup, 2026-11-20) is not a worktree:
    # `git -C` then falls through to the main checkout, detached it every 4 h and found no scripts, so the supervisor
    # gave no verdict and did not run for 53 h. Rebuild it instead.
    if [ -e "$swt/.git" ]; then git-archestack -C "$swt" checkout -q --detach origin/main </dev/null >/dev/null 2>&1
    else rm -rf "$swt"; git-archestack worktree prune </dev/null >/dev/null 2>&1; git-archestack worktree add -q --detach "$swt" origin/main </dev/null >/dev/null 2>&1; fi
    [ -f "$swt/scripts/quality/quality.mjs" ] || { echo "STOP supervisor worktree $swt has no scripts (worktree add failed)"; exit 0; }
    [ -f "$REPO/.env" ] && [ ! -e "$swt/.env" ] && ln -s "$REPO/.env" "$swt/.env"
    echo "wt=$swt"
    # refresh the installed routine guard from origin/main, the approved state (a PR the owner merged: the guard refuses an agent's merge of a PR that
    # touches a protected path); drift is reported by the watchdog and STATUS.md
    node "$swt/scripts/quality/protected.mjs" refresh-hooks --root "$swt" 2>&1 | tail -3
    pre=$(node "$swt/scripts/quality/quality.mjs" precheck supervisor)
    echo "$pre"
    # a batch still gathering (quality.mjs precheck) starts no session; the 12 h system review is model-free, so it runs here either way
    case "$pre" in *JOBS*) ;; *) perl -e 'alarm 120; exec @ARGV' node "$swt/scripts/quality/review.mjs" --apply --if-due >/dev/null 2>&1; exit 0 ;; esac
    node "$swt/scripts/quality/hq.mjs" digest 2>/dev/null | sed 's/^/board: /' || true
    echo "== selftest (any FAIL is a script finding, step 2b)"; node "$swt/scripts/quality/selftest.mjs" 2>&1 | grep -v '^ok ' | tail -15
    echo "== autograde (machine checks of every run, misses already sent to the redo queue)"
    ag=$(perl -e 'alarm 400; exec @ARGV' node "$swt/scripts/quality/autograde.mjs" --apply 2>&1 | tail -40)
    echo "$ag"
    # QA level (qa-level.mjs, the owner 2026-11-22): at high the supervisor judges up to 4 more visitor-facing runs
    node "$swt/scripts/quality/qa-level.mjs" status 2>/dev/null
    node "$swt/scripts/quality/qa-level.mjs" sample-plus --exclude "$(echo "$ag" | grep '^SAMPLE ' | tail -1)" 2>/dev/null
    echo "== system review (every 12 h, no model: what only shows across runs; findings are redo items of kind system)"
    perl -e 'alarm 120; exec @ARGV' node "$swt/scripts/quality/review.mjs" --apply --if-due 2>&1 | tail -12
    if [ -n "$(node "$swt/scripts/quality/eod.mjs" due 2>/dev/null)" ]; then
      echo "== end-of-day digest due (E4): write at most 12 lines from these facts, a recommendation on every decision, then: printf '%s' \"<message>\" | node $swt/scripts/quality/eod.mjs send -"
      node "$swt/scripts/quality/eod.mjs" facts 2>&1 | head -40
    fi
    echo "== redo items marked done (re-grade each)"; node "$swt/scripts/quality/quality.mjs" redo list --all --max 10 | grep ' · done · ' || echo none
    echo "== lessons seen twice with no gate (each needs a machine check)"; node "$swt/scripts/quality/quality.mjs" lesson list --debt
    echo "== procedure"; cat "$swt/agent-team/supervisor.md"
    ;;
  start)
    # Opens a shift in one call (shift.md step 1): slot + worktree, pace, team status, run log, the due
    # duty (taken), inbox, the owner's answers, the rules and this hour's role. Pace, duty and rules come from
    # the fresh worktree, so a shared checkout left on another branch never serves stale rules.
    out=$(acquire_slot)
    echo "$out"
    case "$out" in OK*) ;; *) exit 0 ;; esac
    n=$(echo "$out" | sed -E 's/.*slot=([0-9]+).*/\1/')
    wt=$(wt_of "$n")
    g="$wt/scripts/agent-team-gate.sh"
    run_id="shift-s$n@$(date +%Y-%m-%dT%H%M)"
    echo "$run_id" >"$LOCKS/slot-$n/run_id"
    echo "RUN $run_id"
    # no usage numbers from the agent (a launchd tick has no usage tool): the seat as the content runner last read it
    pace=$(node "$wt/scripts/agent-team-pace.mjs" "$2" "$3" "$4" 2>/dev/null) \
      || pace=$(node "$wt/scripts/agent-team-pace.mjs" --seat "${AGENT_TEAM_RUNNER:-$HOME/.cache/archestack-hq-runner}/runs" 2>/dev/null) || pace="GO (usage unreadable)"
    case "$2" in '') pace="$pace (no usage tool in a tick run is normal: do not note it)" ;; esac
    case "$2" in '') lim=$(seat_limit); case "$lim" in REST*) pace="$lim" ;; esac ;; esac # a limit message in the tick log beats an old reading
    echo "pace: $pace"
    case "$pace" in REST* | SKIP*) release_slot "$n"; echo "${pace%% *}: slot $n released, stop"; exit 0 ;; esac
    # the lead's queue (scripts/quality/lead.mjs): a concrete task with its done-when and why it earns comes before everything below
    # a coordinator job (HQ_JOB_REASON) takes exactly the assignments it names, by id; a session the owner starts by hand takes the first open one
    if [ -n "$HQ_JOB_REASON" ]; then
      asg=$(node "$wt/scripts/quality/lead.mjs" assign take --slot "$n" --job "$HQ_JOB_REASON" 2>/dev/null) || asg="ASSIGNMENT none"
      echo "== JOB: your work is exactly: $HQ_JOB_REASON (no duty, high row, role scan or other pick in this session)"
    else
      asg=$(node "$wt/scripts/quality/lead.mjs" assign take --slot "$n" 2>/dev/null) || asg="ASSIGNMENT none"
    fi
    echo "== assignment (the lead's queue: yours first)"; echo "$asg"
    echo "== team now"; bash "$g" status
    # the coordinator's board (scripts/quality/board.mjs, hq.db): a channel that lags, what runs and what waits; `pnpm hq status` is all of it
    node "$wt/scripts/quality/hq.mjs" digest 2>/dev/null | sed 's/^/board: /' || true
    echo "== run log (pnpm shifts for whole lines)"
    tail -n 6 "$RUNLOG" 2>/dev/null | awk -F'\t' '{ printf "%s · %s · %s · %s\n", $1, $2, $3, substr($4, 1, 160) }'
    node "$wt/scripts/quality/alerts.mjs" 2>/dev/null || echo "alerts: unreadable"
    echo "== redo (2.0: misses sent back to the team; the first one comes before anything else)"
    node "$wt/scripts/quality/quality.mjs" redo list --to shift --max 3
    echo "== post-deploy watches"; perl -e 'alarm 150; exec @ARGV' node "$wt/scripts/quality/watch.mjs" due 2>/dev/null || echo "watch: skipped"
    echo "== $(node "$wt/scripts/quality/qa-level.mjs" status 2>/dev/null || echo 'QA LEVEL unreadable')"
    # live browser sweep of the smoke pages (30 min at high, 6 h at normal); a failure is a severe redo item next run
    perl -e 'alarm 180; exec @ARGV' node "$wt/scripts/quality/check-ui.mjs" --live --if-due 2>&1 | head -12 || echo "check-ui live: skipped"
    # a named job takes a duty only when it names one (agent-team-due take records the duty: taking it for a row job used it up unrun)
    case "$HQ_JOB_REASON" in
      '' | *'duty '*) echo "== duty (2a)"; node "$wt/scripts/agent-team-due.mjs" take $(printf '%s' "$HQ_JOB_REASON" | sed -n 's/.*duty \([a-z0-9-]*\).*/\1/p') ;;
      *) echo "== duty (2a): not this job's" ;;
    esac
    # 2026-11-26: the Ubuntu box was off from 19:50 UTC and no check said so; shifts found it by their PRs waiting on CI
    runners_off=$(gh_capped api repos/your-org/ops/actions/runners --jq '[.runners[] | select(.status != "online") | .name] | join(", ")')
    case "$runners_off" in
      '') ;;
      *) echo "== RUNNERS OFFLINE: $runners_off (every PR waits on CI; the owner told on Status #964, hosted fallback only on his 'ok hosted', docs/runbooks/self-hosted-runner.md): do not re-probe; take work that ships without a merge or open the PR and report it waiting" ;;
    esac
    if job_names_work; then
      high=""
      echo "== open PRs, high/urgent rows, inbox, the owner's answers: not printed (this job names its work; `pnpm hq status` has the PRs)"
    else
    echo "== open hq PRs not green (2a): finish these before new work when 3 or more"
    gh_capped pr list -R your-org/ops --state open --limit 30 --json number,title,statusCheckRollup \
      --jq '.[] | select([.statusCheckRollup[]? | select((.conclusion // .state // "") as $c | $c != "SUCCESS" and $c != "SKIPPED" and $c != "NEUTRAL")] | length > 0) | "pr #\(.number): \(.title)"' ||
      echo "pr list unreadable"
    echo "== high/urgent tasks (2b): an [~] task (in progress) comes before any [ ] one"
    high=$(node "$wt/scripts/agent-team-high.mjs")
    printf '%s\n' "$high"
    echo "== inbox (2c)"; bash "$g" inbox
    echo "== the owner's answers (2c)"
    awk '/^## Chờ duyệt/ { f = 1; next } /^## / { f = 0 } f && (/^- \[x\]/ || /bỏ *$/)' "$wt/HUMAN-TASKS.md"
    fi
    roles=(growth dev cfo qa growth ux cfo ops growth data cfo ceo) # cfo x3 = revenue passes (the owner 2026-11-22)
    role=${roles[$((10#$(date +%H) % 12))]}
    # No token-budget percentage gate (the owner 2026-11-27): from 2026-11-25 the role scan was skipped at 70% of the 5-hour window to keep room
    # for the drain. Order does that now (duty, high rows, PRs and the inbox come before 2f, five real items a session), and only a full
    # window stops a start (pace above, the coordinator's usage limit).
    # The role scan is the last resort, not a habit (the owner 2026-11-28): not while the lead's queue holds work, nor when a shift scanned and
    # found nothing in the last 6 h (the same scan again costs a session and finds the same nothing).
    scan=$(node "$wt/scripts/quality/lead.mjs" rolescan 2>/dev/null) || scan=RUN
    case "$asg" in "ASSIGNMENT none"*) ;; *) scan="SKIP this slot holds an assignment" ;; esac
    [ -n "$HQ_JOB_REASON" ] && scan="SKIP this job names its work"
    echo "== role this hour (2f): $role"
    # token-cost 2026-11-25: the role text (about 2 KB) is read only at step 2f, which a shift reaches when no high/urgent row can move
    if [ "${scan%% *}" = SKIP ]; then
      echo "(no role scan this shift: ${scan#SKIP })"
    elif printf '%s\n' "$high" | grep -q '^HIGH '; then
      echo "(section not printed while high/urgent rows exist; at 2f read '## every role' in $wt/agent-team/roles.md and $wt/agent-team/roles/$role.md)"
    else
      awk -v r="## $role:" '/^## every role/ || index($0, r) == 1 { f = 1; print; next } /^## / { f = 0 } f' "$wt/agent-team/roles.md"
      [ -f "$wt/agent-team/roles/$role.md" ] && cat "$wt/agent-team/roles/$role.md" # role bodies live in roles/<role>.md (off the prompt, the owner's E14 refactor)
    fi
    echo "== rules"; cat "$wt/agent-team/rules.md"
    ;;
  studio-gate)
    # GO when QA'd main waits for prod, a feature is ready or in review, or prod was not checked for 24 h; else IDLE (no model).
    pace=$(node "$GATE_DIR/agent-team-pace.mjs" --seat "${AGENT_TEAM_RUNNER:-$HOME/.cache/archestack-hq-runner}/runs" 2>/dev/null) || pace="GO (usage unreadable)"
    case "$pace" in REST* | SKIP*) echo "IDLE studio: seat $pace"; exit 0 ;; esac
    sg() { (cd "$STUDIO" && git-archestack "$@" </dev/null 2>/dev/null); } # the wrapper mounts the repo of the current directory
    sg fetch -q origin || { echo "IDLE studio: fetch failed"; exit 0; }
    behind=$(sg rev-list --count origin/release..origin/main) || behind=0
    open=$(sg archive origin/main harness/features | tar -xO 2>/dev/null | grep -cE '"status": *"(ready|review)"')
    check=due; [ -f "$QSTATE/studio-prod-checked" ] && ! stale "$QSTATE/studio-prod-checked" 1440 && check=fresh
    asg=$(node "$GATE_DIR/quality/lead.mjs" assign list --to studio 2>/dev/null | grep -c '\[open\]')
    line="behind=$behind open=$open prod-check=$check assignments=${asg:-0} seat: $pace"
    if [ "${behind:-0}" -gt 0 ] || [ "${open:-0}" -gt 0 ] || [ "$check" = due ] || [ "${asg:-0}" -gt 0 ]; then
      echo "GO studio $line"
      [ "${asg:-0}" -gt 0 ] && node "$GATE_DIR/quality/lead.mjs" assign take --slot studio --to studio 2>/dev/null
    else echo "IDLE studio $line"; fi
    ;;
  lead-gate)
    # The lead's no-model gate: its own worktree at fresh origin/main (never a shift slot, never the shared checkout), then the brief.
    # No stuck signal → IDLE, no session. The coordinator owes this job only when the signals changed (coordinator.mjs leadStep).
    lwt="$REPO/.claude/worktrees/lead-routine"
    pace=$(node "$GATE_DIR/agent-team-pace.mjs" --seat "${AGENT_TEAM_RUNNER:-$HOME/.cache/archestack-hq-runner}/runs" 2>/dev/null) || pace="GO (usage unreadable)"
    case "$pace" in REST* | SKIP*) echo "IDLE lead: seat $pace"; exit 0 ;; esac
    git-archestack fetch -q origin </dev/null
    if [ -e "$lwt/.git" ]; then git-archestack -C "$lwt" checkout -q --detach origin/main </dev/null >/dev/null 2>&1
    else rm -rf "$lwt"; git-archestack worktree prune </dev/null >/dev/null 2>&1; git-archestack worktree add -q --detach "$lwt" origin/main </dev/null >/dev/null 2>&1; fi
    [ -f "$lwt/scripts/quality/lead.mjs" ] || { echo "STOP lead worktree $lwt has no scripts (worktree add failed)"; exit 0; }
    [ -f "$REPO/.env" ] && [ ! -e "$lwt/.env" ] && ln -s "$REPO/.env" "$lwt/.env"
    brief=$(perl -e 'alarm 180; exec @ARGV' node "$lwt/scripts/quality/lead.mjs" brief 2>/dev/null)
    nsig=$(printf '%s\n' "$brief" | sed -nE 's/^## Stuck signals \(([0-9]+)\).*/\1/p' | head -1)
    case "$brief" in '# Lead brief'*) ;; *) echo "IDLE lead: the brief failed (node $lwt/scripts/quality/lead.mjs brief)"; exit 0 ;; esac
    # a review job (the team is not steady yet: every 3 h) opens with no stuck signal too; any other job needs one
    case "$HQ_JOB_REASON" in *"review of the last"*) ;; *) if [ "${nsig:-0}" -eq 0 ]; then echo "IDLE lead: no signal"; exit 0; fi ;; esac
    echo "GO lead $nsig stuck signal(s)${HQ_JOB_REASON:+ · $HQ_JOB_REASON}"
    echo "worktree: $lwt (detached at origin/main; branch here, git as git-archestack -C $lwt … from $REPO)"
    echo "== brief ($QSTATE/lead/brief.md)"; printf '%s\n' "$brief"
    echo "== playbook"; cat "$lwt/agent-team/lead.md"
    ;;
  studio)
    [ -n "$2" ] || { echo "usage: studio N"; exit 1; }
    wt=$(swt_of "$2")
    if [ ! -d "$wt" ]; then
      (cd "$STUDIO" && git-archestack fetch -q origin </dev/null && git-archestack worktree add -q --detach "$wt" origin/main </dev/null >/dev/null 2>&1) \
        || { echo "studio worktree add failed"; exit 1; }
      # Gitignored machine notes and secrets are not in a fresh worktree.
      for f in harness/local.md .env .dev.vars; do [ -f "$STUDIO/$f" ] && ln -s "$STUDIO/$f" "$wt/$f"; done
    fi
    echo "STUDIO wt=$wt (git: git-archestack -C $wt … run from $STUDIO; claim exactly as harness/RUN.md Pick says)"
    ;;
  deploy)
    # Invariant (deploy-cover.mjs, src/core/deploy-cover.test.ts): a publish is dispatched only when no refresh run is
    # building, will build or has published main's head. The publish job checks out main after it holds its group, so
    # a run whose publish job has not started carries every merge made before it starts; before 2026-11-30 only a
    # `queued` RUN counted, and two shifts merging together each got a build of the same commit. One caller at a time
    # (the lock is held until the new run is listed), so the second caller always sees the first one's run.
    # A covering run that fails is no cover any more: watch the run this prints and call deploy again if it fails.
    dlock="$LOCKS/deploy"
    n=0
    until mkdir "$dlock" 2>/dev/null; do
      n=$((n + 1)); [ "$n" -gt 40 ] && { echo "DEPLOY busy: $dlock is held by another deploy call"; exit 1; }
      stale "$dlock" 3 && rmdir "$dlock" 2>/dev/null || sleep 5 # a call killed with the lock held: free after 3 min
    done
    trap 'rmdir "$dlock" 2>/dev/null' EXIT
    slot=$(self_slot)
    watch_site() { node "$GATE_DIR/quality/watch.mjs" add --target site --sha "$1" --run-id "$(cat "$LOCKS/slot-$slot/run_id" 2>/dev/null)" --what "refresh run $2"; }
    set -- $(node "$GATE_DIR/deploy-cover.mjs" 2>/dev/null)
    case "$1" in WAIT | BUILDING | LIVE)
      watch_site "$3" "$2"
      case "$1" in
        WAIT) echo "DEPLOY queued already: run $2 has not started its build and will take main as it is then (gh-archestack run watch $2 -R your-org/ops --exit-status < /dev/null)" ;;
        BUILDING) echo "DEPLOY building already: run $2 is building main's head $3 (gh-archestack run watch $2 -R your-org/ops --exit-status < /dev/null)" ;;
        LIVE) echo "DEPLOY live already: run $2 published main's head $3" ;;
      esac
      exit 0 ;;
    esac
    sha=$2; [ "$sha" = "-" ] && sha=''
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    gh_capped workflow run refresh.yml -R your-org/ops -f site_only=true -f force=true || { echo "DEPLOY dispatch failed"; exit 1; }
    # the new run shows up in the list a few seconds after the dispatch; until then --limit 1 is the PREVIOUS run
    # (2026-11-29: a retry printed the failed run's id, so the watch and the shift followed the wrong run)
    id=''
    for _ in 1 2 3 4 5 6 7 8; do
      sleep 5
      id=$(gh_capped run list -R your-org/ops --workflow refresh.yml --event workflow_dispatch --limit 3 --json databaseId,createdAt -q "[.[] | select(.createdAt >= \"$since\")][0].databaseId // empty")
      [ -n "$id" ] && break
    done
    [ -n "$id" ] || { echo "DEPLOY dispatched but no new run listed after 40 s: gh-archestack run list -R your-org/ops --workflow refresh.yml"; exit 1; }
    # watch the deploy at +1 h and +24 h (live, smoke suite, errors), without a model
    [ -n "$sha" ] || sha=$(git-archestack rev-parse origin/main </dev/null 2>/dev/null)
    [ -n "$sha" ] && watch_site "$sha" "$id"
    echo "DEPLOY run $id (gh-archestack run watch $id -R your-org/ops --exit-status < /dev/null)"
    ;;
  release)
    [ -n "$2" ] || { echo "usage: release N"; exit 1; }
    release_slot "$2"
    echo "released slot $2"
    ;;
  claim)
    key=$(echo "$2" | tr -cd 'A-Za-z0-9._-')
    [ -n "$key" ] || { echo "usage: claim KEY"; exit 1; }
    c="$LOCKS/claim-$key"
    # expired claims of any key go here: they were removed only when the same key was claimed again, so the folder kept every old one
    for old in "$LOCKS"/claim-*; do [ -d "$old" ] && dead "$old" "$CLAIM_STALE_MIN" && rm -rf "$old"; done
    if mkdir "$c" 2>/dev/null; then
      echo "$(date '+%H:%M') ${3:-}" >"$c/note"
      own "$c"
      # the slot whose worktree runs this copy of the gate: release N frees its claims, so the next
      # shift can continue the same task instead of starting another (the owner 2026-11-12, WIP)
      self_slot >"$c/slot"
      echo "CLAIMED $key"
    else
      echo "TAKEN $key: $(cat "$c/note" 2>/dev/null)"
    fi
    ;;
  unclaim)
    key=$(echo "$2" | tr -cd 'A-Za-z0-9._-')
    rm -rf "$LOCKS/claim-$key"
    echo "unclaimed $key"
    ;;
  status)
    for s in "$LOCKS"/slot-*; do
      [ -d "$s" ] && echo "shift ${s##*slot-} running since $(stat -f '%Sm' -t '%H:%M' "$s")"
    done
    for c in "$LOCKS"/claim-*; do
      [ -d "$c" ] && ! dead "$c" "$CLAIM_STALE_MIN" && echo "claim ${c##*claim-}: $(cat "$c/note" 2>/dev/null)"
    done
    # Open PRs, also from the owner's own sessions: work in flight that holds no claim (rules.md "Team sense").
    gh-archestack pr list -R your-org/ops --state open --limit 20 --json number,headRefName,title \
      --jq '.[] | "pr #\(.number) \(.headRefName): \(.title)"' </dev/null || echo "pr list unreadable"
    echo "end of status"
    ;;
  inbox)
    git-archestack fetch -q origin </dev/null
    git-archestack show origin/main:agent-team/inbox.md </dev/null | grep -E '^- \[( |~)\]' | while IFS= read -r line; do
      key="inbox-$(md5 -q -s "$(echo "$line" | sed -E 's/^- \[.\] ([0-9-]+ )?//' | cut -c1-120)" | cut -c1-10)"
      state=free
      [ -d "$LOCKS/claim-$key" ] && ! dead "$LOCKS/claim-$key" "$CLAIM_STALE_MIN" && state=taken
      echo "$key $state $line"
    done
    ;;
  report)
    [ -n "$4" ] || { echo "usage: report WHO ITEM DID [LINK...]"; exit 1; }
    # same bar as quality/autograde.mjs formatMiss: refuse here so a bad report is fixed before it is logged (R-20261117-5)
    if ! { echo "$4" | grep -Eiq '(found|researched):' && echo "$4" | grep -Eiq '(did|skipped):'; }; then
      echo 'report refused: DID must hold "found: …" (or "researched: …") and "did: …" (or "skipped: …"); run it again'
      exit 1
    fi
    # the run log and the day issue keep only the first 600 characters of DID: a longer one loses its "did:" and "Advanced:" tail and autograde
    # then grades report-format on the cut text (R-20261123-1: cfo s2, found: ran past 600)
    if [ "$(printf '%s' "$4" | tr '\t\n' '  ' | sed 's/  */ /g; s/ $//' | wc -m | tr -d ' ')" -gt 600 ]; then
      echo 'report refused: DID is over 600 characters and the log keeps only 600, so "did:" or "Advanced:" would be cut off; shorten "found:" and run it again'
      exit 1
    fi
    # a tick run never has the usage tool and the gate reads the seat itself: noting it is noise the system review turned into a redo item (R-20261120-8)
    if echo "$4 $3" | grep -Eiq 'usage tool'; then
      echo 'report refused: drop the "usage tool" note; a tick run has no such tool and the gate already read the seat (the "pace:" line); run it again'
      exit 1
    fi
    # EXPECTATIONS.md: every run says which expectation it moved, or why none (the evolve cycle measures these claims)
    if ! echo "$4" | grep -Eiq "$ADV_RE"; then
      echo 'report refused: DID must end with "Advanced: E2, E3" (the expectations in EXPECTATIONS.md this run moved, proof above) or "Advanced: none, <why>"; run it again'
      exit 1
    fi
    if prev=$(repeat_idle "$4"); then
      echo "report refused: the run before you was idle on the same blocker (\"${prev}\"). Do not re-probe it: take the next item (board, inbox, your role's scan) and ship it in this run (the owner 2026-11-22). Only if three items failed, name them: \"tried: A; B; C\"; run it again"
      exit 1
    fi
    # a run that did something names its PR: same rule autograde grades an hour later as an `evidence` miss (R-20261122-1, -2)
    if [ -z "$GATE_TEST" ] && ! bad=$(node "$GATE_DIR/check-evidence.mjs" "$2" "$3" "$4" "${@:5}" 2>/dev/null) && [ -n "$bad" ]; then
      echo "report refused: $bad"
      exit 1
    fi
    # a page link that answers 4xx/5xx is refused here, same rule as autograde's live check (R-20261119-13, -15)
    if [ -z "$GATE_TEST" ] && ! bad=$(perl -e 'alarm 90; exec @ARGV' node "$GATE_DIR/quality/check-links.mjs" "$4" "${@:5}" 2>/dev/null) && [ -n "$bad" ]; then
      echo "report refused: $bad"
      echo 'fix the link (open it first), or write "live after the next refresh" in DID when the page ships with the next run; run it again'
      exit 1
    fi
    # a merged PR that changes site pages, components or layouts needs a smoke scenario in this report's PRs: the same
    # rule autograde grades an hour later as a redo item (R-20261120-7)
    if [ -z "$GATE_TEST" ] && ! bad=$(perl -e 'alarm 60; exec @ARGV' node "$GATE_DIR/quality/check-smoke.mjs" "${@:5}" 2>/dev/null) && [ -n "$bad" ]; then
      echo "report refused: $bad"
      echo 'add a scenario for it to agent-team/smoke.json in a small PR (merge it, check it on the live URL), link that PR in the report too; run it again'
      exit 1
    fi
    links="${*:5}" # the PR first, then the pages to check it on; the board's Done page shows each
    # this Claude session's tokens so far (its own transcript; subagents not counted): "IN CACHED OUT",
    # IN = input + cache writes. Empty outside Claude Code.
    tokens=""
    transcript=$(ls "$HOME"/.claude/projects/*/"${CLAUDE_CODE_SESSION_ID:-none}".jsonl 2>/dev/null | head -1)
    [ -n "$transcript" ] && tokens=$(jq -rs '[.[] | select(.type == "assistant" and .message.usage) | .message] | unique_by(.id) | map(.usage)
      | "\(map(.input_tokens + .cache_creation_input_tokens) | add // 0) \(map(.cache_read_input_tokens) | add // 0) \(map(.output_tokens) | add // 0)"' "$transcript" 2>/dev/null)
    # tool calls of this session, the cost the quality loop tracks next to tokens
    calls=""
    [ -n "$transcript" ] && calls=$(jq -s '[.[] | select(.type == "assistant") | .message.content[]? | select(.type == "tool_use")] | length' "$transcript" 2>/dev/null)
    slot=$(self_slot)
    run_id=$(cat "$LOCKS/slot-$slot/run_id" 2>/dev/null)
    # Three or more items a session (the owner 2026-11-23, shift.md): each report records its own item's tokens and calls (the change since
    # this session's last report, so autograde's per-run cost bar still holds) under run id <run>#2, #3 …
    case "$2" in owner|owner-session*|claude|claude\ *) routine=owner ;; lead*) routine=lead ;; *) routine=shift ;; esac
    # a slot's run id names the routine: a shift working a lead assignment may call itself "lead s1", it is still a shift (2026-12-09)
    case "$run_id" in shift-*) routine=shift ;; esac
    # no slot (the lead, side sessions): one run id per Claude session, kept beside its mark, so a second report is #2 with its own
    # share, not the running total again under a new minute (2026-11-29: lead@1105 + lead@1106 were one session counted twice)
    mdir=""
    if [ -n "$slot" ] && [ -d "$LOCKS/slot-$slot" ]; then mdir="$LOCKS/slot-$slot"
    elif [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
      mdir="$LOCKS/session-$CLAUDE_CODE_SESSION_ID"; mkdir -p "$mdir"
      [ -s "$mdir/run_id" ] || echo "$routine@$(date +%Y-%m-%dT%H%M)" >"$mdir/run_id"
      run_id=$(cat "$mdir/run_id")
    fi
    mark="$mdir/reported"
    if [ -n "$mdir" ] && [ -n "$tokens" ]; then
      read -r tin tca tout <<<"$tokens"
      k=1 ccum=${calls:-0}
      if [ -f "$mark" ]; then
        read -r pin pca pout pcalls pk psid <"$mark"
        if [ "$psid" = "${CLAUDE_CODE_SESSION_ID:-none}" ]; then
          k=$((pk + 1))
          tokens="$((tin - pin)) $((tca - pca)) $((tout - pout))"
          calls=$((${calls:-0} - pcalls))
          run_id="$run_id#$k"
        fi
      fi
      echo "$tin $tca $tout $ccum $k ${CLAUDE_CODE_SESSION_ID:-none}" >"$mark"
    fi
    node "$GATE_DIR/quality/quality.mjs" run --run-id "${run_id:-$routine@$(date +%Y-%m-%dT%H%M)}" --routine "$routine" --who "$2" --item "$3" \
      --did "$4" --links "$links" --tokens "$tokens" --calls "${calls:-0}" >/dev/null 2>&1 || echo "quality: run not recorded"
    # a merged Studio PR deploys to the RC: watch it at +1 h and +24 h
    for l in $links; do
      case "$l" in https://github.com/archestack/studio/pull/*)
        sha=$(gh_capped pr view "${l##*/}" -R archestack/studio --json state,mergeCommit -q 'select(.state == "MERGED") | .mergeCommit.oid')
        [ -n "$sha" ] && node "$GATE_DIR/quality/watch.mjs" add --target studio-rc --sha "$sha" --run-id "$run_id" --what "$3" >/dev/null ;;
      esac
    done
    mkdir -p "$(dirname "$RUNLOG")"
    clean() { printf '%s' "$1" | tr '\t\n' '  ' | sed 's/  */ /g; s/ $//' | cut -c1-"$2"; }
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date '+%Y-%m-%d %H:%M')" "$(clean "$2" 40)" "$(clean "$3" 80)" \
      "$(clean "$4" 600)" "$(clean "$links" 600)" "$tokens" >>"$RUNLOG"
    n=$(day_issue)
    body="**$(date '+%H:%M') · $(clean "$2" 40) · $(clean "$3" 80)**
$(clean "$4" 600)${links:+ → $(clean "$links" 600)}${tokens:+
tokens (in, cached, out): $tokens}"
    if [ -n "$n" ] && gh_capped issue comment "$n" -R your-org/ops --body "$body" >/dev/null; then
      echo "logged (cloud: hq #$n)"
    else
      echo "logged (cloud: skipped, local only)"
    fi
    # the web ops board's Mac facts (routine last run, content logs, minutes), 60 s cap, never fails the shift
    perl -e 'alarm 60; exec @ARGV' pnpm -s ops:push </dev/null >/dev/null 2>&1 || echo "ops push: skipped"
    ;;
  log)
    [ -f "$RUNLOG" ] || { echo "run log empty"; exit 0; }
    tail -n "${2:-10}" "$RUNLOG" | awk -F'\t' '{ printf "%s · %s · %s\n    %s%s%s\n", $1, $2, $3, $4, ($5 != "" ? " → " $5 : ""), ($6 != "" ? "\n    tokens (in, cached, out): " $6 : "") }'
    ;;
  *)
    echo "usage: agent-team-gate.sh acquire | release N | claim KEY [NOTE] | unclaim KEY | status | inbox | report WHO ITEM DID [LINK...] | log [N] | deploy"
    exit 1
    ;;
esac
