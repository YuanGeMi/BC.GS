#!/usr/bin/env bash
# SSH forced command for GitHub Actions → /opt/bcgs.
# authorized_keys:
#   command="/opt/bcgs/scripts/deploy-ci.sh",restrict,no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA… bcgs-deploy
# Accepts only: deploy <40-hex sha>
# The real deploy runs detached so a dropped SSH channel cannot kill a half-finished switch.
set -euo pipefail
export LC_ALL=C
export GIT_TERMINAL_PROMPT=0

ROOT="${DEPLOY_ROOT:-/opt/bcgs}"
LOG_DIR="${DEPLOY_CI_LOG_DIR:-$ROOT/.deploy-state}"
LOCK_FILE="$LOG_DIR/deploy.lock"
HEALTH_URL="${DEPLOY_HEALTH_URL:-http://127.0.0.1:3200/api/health}"
DISK_MIN_MB="${DISK_MIN_MB:-2048}"
PARSED_SHA=""

mkdir -p "$LOG_DIR" 2>/dev/null || true
chmod 700 "$LOG_DIR" 2>/dev/null || true

ci_log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG_DIR/deploy-ci.log" 2>/dev/null || true
  printf '[deploy-ci] %s\n' "$*"
}

reject() {
  ci_log "REJECT: $*"
  printf 'ERROR: %s\n' "$*" >&2
  exit 2
}

# Allow only "deploy" plus one 40-char lowercase hex sha.
parse_command() {
  local raw="$1"
  PARSED_SHA=""
  [ -n "$raw" ] || reject "empty command (interactive shell refused)"
  case "$raw" in
    *$'\n'*|*$'\r'*|*$'\t'*) reject "control characters not allowed" ;;
  esac
  if printf '%s' "$raw" | grep -qE '[^a-z0-9 ]|^ | $|  '; then
    reject "disallowed characters in command"
  fi
  local -a tokens=()
  read -r -a tokens <<< "$raw"
  [ "${#tokens[@]}" -eq 2 ] || reject "usage: deploy <40-hex-sha>"
  [ "${tokens[0]}" = "deploy" ] || reject "unknown command (allowlist: deploy)"
  [[ "${tokens[1]}" =~ ^[a-f0-9]{40}$ ]] || reject "sha must be exactly 40 lowercase hex chars"
  PARSED_SHA="${tokens[1]}"
}

redact_pipe() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "${DATABASE_URL:-}" ]; then line="${line//"$DATABASE_URL"/[REDACTED]}"; fi
    if [ -n "${DIRECT_URL:-}" ]; then line="${line//"$DIRECT_URL"/[REDACTED]}"; fi
    if [ -n "${BETTER_AUTH_SECRET:-}" ]; then line="${line//"$BETTER_AUTH_SECRET"/[REDACTED]}"; fi
    line="$(printf '%s' "$line" | sed -E 's#postgres(ql)?://[^[:space:]]+#postgresql://[REDACTED]#g')"
    printf '%s\n' "$line"
  done
}

run_redacted() {
  local rc
  set -o pipefail
  "$@" 2>&1 | redact_pipe
  rc="${PIPESTATUS[0]}"
  set +o pipefail
  return "$rc"
}

load_env() {
  [ -f "$ROOT/.env" ] || {
    printf 'deploy_result=failed_unchanged\n'
    ci_log "missing $ROOT/.env"
    exit 1
  }
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/.env"
  set +a
  local missing=() name
  for name in DATABASE_URL DIRECT_URL BETTER_AUTH_SECRET NEXT_PUBLIC_SITE_URL; do
    if [ -z "${!name:-}" ]; then missing+=("$name"); fi
  done
  if [ "${#missing[@]}" -gt 0 ]; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "missing env (names only): ${missing[*]}"
    exit 1
  fi
}

# TCP only. The value of DATABASE_URL is never printed.
check_db() {
  local url="${DATABASE_URL}" host port
  if [[ ! "$url" =~ ^postgres(ql)?://[^[:space:]]+@([^/:[:space:]]+)(:([0-9]{1,5}))?(/|$) ]]; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "DATABASE_URL is not a postgres URL (value not logged)"
    exit 1
  fi
  host="${BASH_REMATCH[2]}"
  port="${BASH_REMATCH[4]:-5432}"
  if ! timeout 5 bash -c "echo >/dev/tcp/${host}/${port}" 2>/dev/null; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "database not reachable at ${host}:${port}"
    exit 1
  fi
  ci_log "database reachable at ${host}:${port}"
}

check_disk() {
  local avail
  avail="$(df -Pm "$ROOT" | awk 'NR==2 {print $4}')"
  if [ -z "$avail" ] || [ "$avail" -lt "$DISK_MIN_MB" ]; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "free disk ${avail:-unknown}MB < ${DISK_MIN_MB}MB"
    exit 1
  fi
  ci_log "disk free: ${avail}MB"
}

run_detached_stream() {
  local out="$1"
  shift
  : >"$out"
  if command -v setsid >/dev/null 2>&1; then
    setsid "$@" >>"$out" 2>&1 </dev/null &
  else
    ( trap '' HUP; exec "$@" ) >>"$out" 2>&1 </dev/null &
  fi
  local pid=$!
  # Stream the log while the child runs. A dropped SSH channel kills this
  # tail only; setsid keeps the deploy alive.
  if tail --pid="$pid" -n +1 -f "$out" 2>/dev/null; then
    :
  else
    local prev=0 size
    while kill -0 "$pid" 2>/dev/null; do
      size="$(wc -c <"$out" | tr -d ' ')"
      if [ "$size" -gt "$prev" ]; then
        dd if="$out" bs=1 skip="$prev" 2>/dev/null || true
        prev=$size
      fi
      sleep 0.5
    done
    size="$(wc -c <"$out" | tr -d ' ')"
    if [ "$size" -gt "$prev" ]; then
      dd if="$out" bs=1 skip="$prev" 2>/dev/null || true
    fi
  fi
  wait "$pid"
}

do_deploy() {
  local sha="$1"
  local short="${sha:0:12}"
  local prev_cid="" prev_image_id="" prev_version="" web_image="" net=""
  cd "$ROOT"
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "another deploy holds $LOCK_FILE"
    exit 1
  fi

  ci_log "fetch origin main"
  if ! GIT_SSH_COMMAND="ssh -o BatchMode=yes" timeout 90 git fetch --quiet origin main; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "git fetch failed"
    exit 1
  fi
  if ! git cat-file -e "${sha}^{commit}" 2>/dev/null; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "sha not found after fetch"
    exit 1
  fi
  if ! git merge-base --is-ancestor "$sha" refs/remotes/origin/main; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "sha is not on origin/main"
    exit 1
  fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "tracked local changes; refusing checkout"
    exit 1
  fi
  git checkout --detach "$sha"
  ci_log "checked out $sha"

  check_disk
  load_env
  export APP_VERSION="$short"
  check_db

  prev_cid="$(docker compose ps -q web | head -n 1 || true)"
  if [ -n "$prev_cid" ]; then
    prev_image_id="$(docker inspect -f '{{.Image}}' "$prev_cid")"
    prev_version="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$prev_cid" | sed -n 's/^APP_VERSION=//p' | head -n 1)"
    net="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{"\n"}}{{end}}' "$prev_cid" | head -n 1)"
  fi
  web_image="$(docker compose config --images | head -n 1)"
  ci_log "previous image ${prev_image_id:-none} version ${prev_version:-none}"

  # Build before migrate. Neither step recreates the running web container.
  ci_log "docker compose build web APP_VERSION=$short"
  if ! run_redacted docker compose build web; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "image build failed"
    exit 1
  fi
  ci_log "tag builder for prisma migrate"
  if ! run_redacted docker build --target build \
    --build-arg "NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}" \
    --build-arg "MEDIA_PUBLIC_BASE=${MEDIA_PUBLIC_BASE:-https://www.bc.gs/media}" \
    --secret id=database_url,env=DATABASE_URL \
    --secret id=better_auth_secret,env=BETTER_AUTH_SECRET \
    -t "bcgs-builder:${short}" \
    .; then
    printf 'deploy_result=failed_unchanged\n'
    ci_log "builder image failed"
    exit 1
  fi

  ci_log "prisma migrate deploy"
  local run_net=()
  if [ -n "$net" ]; then run_net=(--network "$net"); fi
  if ! run_redacted docker run --rm "${run_net[@]}" --env-file "$ROOT/.env" \
    -e PRISMA_HIDE_UPDATE_MESSAGE=1 \
    "bcgs-builder:${short}" \
    npx prisma migrate deploy; then
    docker rmi "bcgs-builder:${short}" >/dev/null 2>&1 || true
    printf 'deploy_result=failed_unchanged\n'
    ci_log "migrate failed; running container left in place"
    exit 1
  fi
  docker rmi "bcgs-builder:${short}" >/dev/null 2>&1 || true

  ci_log "switch: docker compose up -d --wait web"
  if ! run_redacted docker compose up -d --wait --wait-timeout 180 web; then
    restore_previous "$prev_image_id" "$prev_version" "$web_image" || exit 1
    exit 1
  fi
  if ! wait_for_version "$short"; then
    restore_previous "$prev_image_id" "$prev_version" "$web_image" || exit 1
    exit 1
  fi
  printf 'deploy_result=ok\n'
  printf 'deploy_version=%s\n' "$short"
  ci_log "deploy ok version=$short"
}

wait_for_version() {
  local want="$1" i body ver
  for i in $(seq 1 20); do
    body="$(curl -fsS --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
    ver="$(printf '%s' "$body" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
    if [ "$ver" = "$want" ]; then
      ci_log "local health version=$ver"
      return 0
    fi
    ci_log "waiting for version=$want (got=${ver:-none}) try=$i"
    sleep 3
  done
  return 1
}

restore_previous() {
  local image_id="$1" version="$2" name="$3"
  if [ -z "$image_id" ] || [ -z "$name" ]; then
    printf 'deploy_result=failed_no_rollback\n'
    ci_log "no previous image to restore"
    return 1
  fi
  ci_log "restoring previous release"
  export APP_VERSION="${version:-}"
  if ! docker tag "$image_id" "$name"; then
    printf 'deploy_result=failed_no_rollback\n'
    return 1
  fi
  if run_redacted docker compose up -d --no-build --force-recreate --wait --wait-timeout 180 web; then
    printf 'deploy_result=failed_rolled_back\n'
    ci_log "previous release restored"
    return 0
  fi
  printf 'deploy_result=failed_no_rollback\n'
  ci_log "rollback up failed"
  return 1
}

self_check() {
  local rc got sha
  assert_reject() {
    set +e
    SSH_ORIGINAL_COMMAND="$1" bash "$0" --parse-only >/dev/null 2>&1
    rc=$?
    set -e
    [ "$rc" -eq 2 ] || {
      printf 'expected reject rc=2 for [%s], got %s\n' "$1" "$rc"
      exit 1
    }
  }
  assert_reject ""
  assert_reject "deploy"
  assert_reject "status"
  assert_reject "deploy abc"
  assert_reject "deploy $(printf 'A%.0s' {1..40})"
  assert_reject "deploy $(printf 'a%.0s' {1..39})"
  assert_reject "deploy $(printf 'a%.0s' {1..40}) extra"
  assert_reject $'deploy aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nrm'
  sha="$(printf 'ab%.0s' {1..20})"
  got="$(SSH_ORIGINAL_COMMAND="deploy $sha" bash "$0" --parse-only)"
  [ "$got" = "$sha" ] || {
    printf 'expected sha %s, got %s\n' "$sha" "$got"
    exit 1
  }
  printf 'self-check ok\n'
}

if [ "${1:-}" = "--self-check" ]; then
  self_check
  exit 0
fi

if [ "${1:-}" = "--parse-only" ]; then
  parse_command "${SSH_ORIGINAL_COMMAND-}"
  printf '%s\n' "$PARSED_SHA"
  exit 0
fi

if [ "${1:-}" = "--run" ]; then
  [[ "${2:-}" =~ ^[a-f0-9]{40}$ ]] || exit 2
  do_deploy "$2"
  exit 0
fi

parse_command "${SSH_ORIGINAL_COMMAND-}"
OUT_LOG="$LOG_DIR/deploy-${PARSED_SHA}.log"
ci_log "detached deploy $PARSED_SHA → $OUT_LOG"
# Child must not see the forced command, or it would parse it again.
run_detached_stream "$OUT_LOG" env -u SSH_ORIGINAL_COMMAND bash "$0" --run "$PARSED_SHA"
exit $?
