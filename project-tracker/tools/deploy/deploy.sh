#!/usr/bin/env bash
# Marginalia deploy -- ships origin/<branch> to the MacMini. Run it from the
# MBP (it goes over ssh) or from the mini itself (it runs in place, no ssh).
#
#   make deploy                         # preferred entry (from project-tracker/)
#   bash tools/deploy/deploy.sh         # equivalent
#   bash tools/deploy/deploy.sh --check # report the mini's state, change nothing
#
# Deploy ships whatever is on origin/<branch>, NOT your working tree. Workflow:
#
#   1. edit on the MBP
#   2. git commit && git push          (origin/main on GitHub)
#   3. make deploy                      (mini pulls, builds, restarts)
#
# The mini builds host-native artifacts (duckdb binding, spago output/, the
# frontend bundle) from source -- nothing large is shipped over the wire. The
# current remote-deploy.sh is scp'd over each run so the mini never executes a
# stale copy of the deploy logic.
#
# Env overrides: MARGINALIA_DEPLOY_HOST, MARGINALIA_REMOTE_DIR, DEPLOY_BRANCH.

set -euo pipefail

HOST="${MARGINALIA_DEPLOY_HOST:-andrew@andrews-mac-mini}"
REMOTE_DIR="${MARGINALIA_REMOTE_DIR:-/Users/andrew/work/marginalia-demo/project-tracker}"
BRANCH="${DEPLOY_BRANCH:-main}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

c_info=$'\033[36m'; c_err=$'\033[31m'; c_off=$'\033[0m'
log() { printf '%s[deploy]%s %s\n' "$c_info" "$c_off" "$*"; }
die() { printf '%s[deploy] ERROR:%s %s\n' "$c_err" "$c_off" "$*" >&2; exit 1; }

CHECK=0; [ "${1:-}" = "--check" ] && CHECK=1

GIT_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
g() { git -C "$GIT_ROOT" "$@"; }

if [ "$CHECK" = "0" ]; then
  # Guard: don't deploy commits you forgot to push. Deploy ships origin/<branch>.
  g fetch --quiet origin "$BRANCH"
  UNPUSHED="$(g rev-list --count "origin/$BRANCH..$BRANCH" 2>/dev/null || echo '?')"
  [ "$UNPUSHED" = "0" ] || die "$UNPUSHED local commit(s) on $BRANCH not pushed to origin -- run 'git push' first."
  log "origin/$BRANCH = $(g rev-parse --short "origin/$BRANCH") -- shipping to $HOST"
fi

# On the mini itself there is nothing to ssh to: run the same remote-deploy.sh
# in place. (ssh from the mini to its own tailnet name fails host-key
# verification, and would be a pointless round trip if it didn't.) The target
# is local when its host part is this machine's name -- macOS reports the mini
# as "Mac" from `hostname`, so LocalHostName is compared too -- and its user
# part, if any, is the current user.
target_is_local() {
  local target_user="" target_host="$HOST" name
  case "$HOST" in *@*) target_user="${HOST%%@*}"; target_host="${HOST#*@}" ;; esac
  [ -z "$target_user" ] || [ "$target_user" = "$(id -un)" ] || return 1
  target_host="$(printf '%s' "${target_host%%.*}" | tr '[:upper:]' '[:lower:]')"
  for name in "$(hostname -s 2>/dev/null)" "$(scutil --get LocalHostName 2>/dev/null)"; do
    [ -n "$name" ] || continue
    [ "$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')" = "$target_host" ] && return 0
  done
  return 1
}

if target_is_local; then
  [ -d "$REMOTE_DIR" ] || die "$REMOTE_DIR is missing"
  log "already on ${HOST#*@} -- running the deploy in place, no ssh"
  echo "------------------------------------------------------------"
  MARGINALIA_DIR="$REMOTE_DIR" DEPLOY_BRANCH="$BRANCH" DEPLOY_CHECK="$CHECK" \
    bash "$SCRIPT_DIR/remote-deploy.sh"
  echo "------------------------------------------------------------"
else
  ssh -o ConnectTimeout=10 "$HOST" "test -d '$REMOTE_DIR'" \
    || die "cannot reach $HOST, or $REMOTE_DIR is missing"

  log "shipping current deploy logic to the mini..."
  scp -q "$SCRIPT_DIR/remote-deploy.sh" "$HOST:/tmp/marginalia-remote-deploy.sh" \
    || die "scp of remote-deploy.sh failed"

  REMOTE_ENV="MARGINALIA_DIR='$REMOTE_DIR' DEPLOY_BRANCH='$BRANCH'"
  [ "$CHECK" = "1" ] && REMOTE_ENV="$REMOTE_ENV DEPLOY_CHECK=1"

  log "running remote deploy on $HOST..."
  echo "------------------------------------------------------------"
  ssh -o ConnectTimeout=10 "$HOST" "$REMOTE_ENV bash /tmp/marginalia-remote-deploy.sh"
  echo "------------------------------------------------------------"
fi
log "done."
