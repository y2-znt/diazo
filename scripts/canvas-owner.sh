#!/usr/bin/env bash
# CANVAS_OWNER flip, return and preflight helper (DIA-60-8).
# Never run this against the live instance from the ticket that adds it.
# See docs/runbooks/canvas-owner.md for the exact operations.
set -euo pipefail

BIN=${DIAZO_SERVER_BIN:-target/release/diazo-server}
BASE_URL=${BASE_URL:-http://127.0.0.1:4400}

usage() {
  cat <<'EOF'
Usage: scripts/canvas-owner.sh <command>

Commands:
  preflight              read-only load of every canvas with `diazo-server --preflight`
  drain [URL]            verified drain of the owner answering at URL (default $BASE_URL)
  health [URL]           canvas owner health (Rust, internal route)
  flip-to-rust           preflight, drain Node, stop, start with CANVAS_OWNER=rust
  return-to-node         drain Rust, stop, start with CANVAS_OWNER=node

Environment:
  CANVAS_VERSIONS_FILE   versions file shared by Node and Rust (required for drain/health)
  BASE_URL               public origin (default http://127.0.0.1:4400)
  DIAZO_SERVER_BIN       Rust binary (default target/release/diazo-server)
  STOP_CMD, START_CMD    shell commands for the two-process stop/start (flip/return only)
  DATABASE_URL, PGSSLMODE, BETTER_AUTH_URL for --preflight
  CANVAS_OWNER_STOP_SECONDS   seconds to wait for the old owner port to close (default 30)
  CANVAS_OWNER_START_SECONDS  seconds to wait for the new owner /healthz (default 60)
EOF
}

secret() {
  if [ -z "${CANVAS_VERSIONS_FILE:-}" ] || [ ! -r "$CANVAS_VERSIONS_FILE" ]; then
    echo "CANVAS_VERSIONS_FILE must point to the readable canvas versions file" >&2
    exit 2
  fi
  LC_ALL=C dd if="$CANVAS_VERSIONS_FILE" bs=1 skip=8 count=64 2>/dev/null
}

header() {
  printf 'x-diazo-secret: '
  secret
  printf '\n'
}

preflight() {
  if [ ! -x "$BIN" ]; then
    echo "Rust binary not found or not executable: $BIN" >&2
    exit 2
  fi
  "$BIN" --preflight
}

drain() {
  local url=${1:-$BASE_URL} body code auth
  auth=$(header) || true
  if [ "${#auth}" != 80 ]; then
    echo "drain refused: canvas secret header is incomplete; the owner stays in place" >&2
    return 1
  fi
  body=$(mktemp)
  if ! code=$(curl -sS -o "$body" -w '%{http_code}' -X POST -H @- "$url/internal/canvas-drain" <<<"$auth"); then
    code=000
  fi
  cat "$body"
  printf '\n'
  if [ "$code" != 200 ] || ! grep -q '"ok":true' "$body"; then
    rm -f "$body"
    echo "drain refused (HTTP $code): the owner stays in place" >&2
    return 1
  fi
  rm -f "$body"
}

health() {
  local url=${1:-$BASE_URL} auth
  auth=$(header) || true
  if [ "${#auth}" != 80 ]; then
    echo "canvas secret header is incomplete; refusing to read owner health" >&2
    return 1
  fi
  curl -fsS -H @- "$url/internal/canvas-owner/health" <<<"$auth"
  printf '\n'
}

wait_for_server() {
  local url=$1 limit=${CANVAS_OWNER_START_SECONDS:-60} i=0 status
  while [ "$i" -lt "$limit" ]; do
    i=$((i + 1))
    if ! status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url/healthz" 2>/dev/null); then
      status=000
    fi
    if [ "$status" = 200 ]; then
      return 0
    fi
    sleep 1
  done
  echo "server at $url did not answer /healthz within $limit s" >&2
  return 1
}

wait_for_stop() {
  local url=$1 limit=${CANVAS_OWNER_STOP_SECONDS:-30} i=0 status rc
  while [ "$i" -lt "$limit" ]; do
    i=$((i + 1))
    if status=$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "$url/healthz" 2>/dev/null); then
      : # still answering; the old owner may still be draining or running
    else
      rc=$?
      # 7: connection refused; anything but a timeout means the port is gone.
      if [ "$rc" = 7 ] || { [ "$rc" != 28 ] && [ "$status" = 000 ]; }; then
        return 0
      fi
    fi
    sleep 1
  done
  echo "old owner still answers at $url/healthz after $limit s; refusing to start another owner" >&2
  return 1
}

assert_rust_owner() {
  local url=$1 status auth
  auth=$(header) || true
  if [ "${#auth}" != 80 ]; then
    echo "Rust owner health check failed at $url: canvas secret header is incomplete" >&2
    return 1
  fi
  if ! curl -fsS -H @- "$url/internal/canvas-owner/health" >/dev/null <<<"$auth"; then
    echo "Rust owner health check failed at $url" >&2
    return 1
  fi
  status=$(curl -s -o /dev/null -w '%{http_code}' "$url/api/canvases")
  if [ "$status" = 503 ]; then
    echo "canvas routes still answer 503 after starting Rust owner" >&2
    return 1
  fi
}

assert_node_owner() {
  local url=$1 code status auth
  auth=$(header) || true
  if [ "${#auth}" != 80 ]; then
    echo "expected Node owner at $url, but the canvas secret header is incomplete" >&2
    return 1
  fi
  if ! code=$(curl -sS -o /dev/null -w '%{http_code}' -H @- "$url/internal/canvas-owner/health" <<<"$auth"); then
    code=000
  fi
  if [ "$code" != 404 ]; then
    echo "expected Node owner at $url, but the Rust owner health endpoint answered HTTP $code" >&2
    return 1
  fi
  status=$(curl -s -o /dev/null -w '%{http_code}' "$url/api/canvases")
  if [ "$status" = 503 ] || [ "$status" = 000 ]; then
    echo "canvas routes answer $status after starting Node owner" >&2
    return 1
  fi
}

require_hooks() {
  if [ -z "${STOP_CMD:-}" ] || [ -z "${START_CMD:-}" ]; then
    echo "STOP_CMD and START_CMD must be set for this command (see docs/runbooks/canvas-owner.md)" >&2
    exit 2
  fi
}

flip_to_rust() {
  require_hooks
  if [ "${CANVAS_OWNER:-}" != rust ]; then
    echo "Set CANVAS_OWNER=rust in the target environment before flip-to-rust" >&2
    exit 2
  fi
  if [ -z "${RUST_SERVER_BIN:-}" ] || [ -z "${DATABASE_URL:-}" ]; then
    echo "CANVAS_OWNER=rust needs RUST_SERVER_BIN and DATABASE_URL" >&2
    exit 2
  fi
  preflight
  drain "$BASE_URL"
  sh -c "$STOP_CMD"
  wait_for_stop "$BASE_URL"
  CANVAS_OWNER=rust sh -c "$START_CMD"
  wait_for_server "$BASE_URL"
  assert_rust_owner "$BASE_URL"
  echo "Rust owns every canvas at $BASE_URL"
}

return_to_node() {
  require_hooks
  if [ -n "${CANVAS_OWNER:-}" ] && [ "$CANVAS_OWNER" != node ]; then
    echo "Set CANVAS_OWNER=node (or unset it) before return-to-node" >&2
    exit 2
  fi
  drain "$BASE_URL"
  sh -c "$STOP_CMD"
  wait_for_stop "$BASE_URL"
  CANVAS_OWNER=node sh -c "$START_CMD"
  wait_for_server "$BASE_URL"
  assert_node_owner "$BASE_URL"
  echo "Node owns every canvas at $BASE_URL"
}

case "${1:-}" in
  preflight)
    preflight
    ;;
  drain)
    drain "${2:-$BASE_URL}"
    ;;
  health)
    health "${2:-$BASE_URL}"
    ;;
  flip-to-rust)
    flip_to_rust
    ;;
  return-to-node)
    return_to_node
    ;;
  *)
    usage
    exit 2
    ;;
esac
