#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "missing runtime env: $ENV_FILE" >&2
  exit 1
fi

compose=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

"${compose[@]}" config --quiet
"${compose[@]}" up -d --remove-orphans
"$SCRIPT_DIR/init-admin.sh"

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

wait_for_health() {
  local name="$1"
  local url="$2"

  for attempt in $(seq 1 30); do
    if curl -fsS --connect-timeout 2 --max-time 5 "$url" >/dev/null; then
      echo "$name health check passed"
      return 0
    fi
    sleep 2
  done

  echo "$name health check failed after 60 seconds: $url" >&2
  return 1
}

wait_for_health "memory-core" "http://127.0.0.1:${MEMORY_CORE_PORT:-18420}/health"
wait_for_health "memory-panel" "http://127.0.0.1:${PANEL_PORT:-18125}/health"
wait_for_health "memory-knowledge" "http://127.0.0.1:${KNOWLEDGE_PORT:-18424}/health"
wait_for_health "memory-proxy" "http://127.0.0.1:${PROXY_PORT:-18096}/health"

"${compose[@]}" ps
echo "TencentDB Agent Memory compose stack is healthy."
