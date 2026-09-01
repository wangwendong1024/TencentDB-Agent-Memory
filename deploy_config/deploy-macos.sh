#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
DOCKER_BIN="${DOCKER_BIN:-/usr/local/bin/docker}"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
MACOS_COMPOSE_FILE="$SCRIPT_DIR/docker-compose.macos.yml"
PIPELINE_PAUSED_COMPOSE_FILE="$SCRIPT_DIR/docker-compose.pipeline-paused.yml"

if [[ ! -x "$DOCKER_BIN" ]]; then
  echo "Docker CLI is not executable: $DOCKER_BIN" >&2
  exit 1
fi
if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing runtime env: $ENV_FILE" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${TDAI_DEPLOY_ROOT:?TDAI_DEPLOY_ROOT is required}"
: "${MEMORY_CORE_IMAGE:?MEMORY_CORE_IMAGE is required}"
: "${MEMORY_CORE_VOLUME_NAME:?MEMORY_CORE_VOLUME_NAME is required}"
: "${PROXY_IMAGE:?PROXY_IMAGE is required}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
DOCKER_BUILD_HTTP_PROXY="${DOCKER_BUILD_HTTP_PROXY:-http://host.docker.internal:17899}"
DOCKER_BUILD_NO_PROXY="${DOCKER_BUILD_NO_PROXY:-localhost,127.0.0.1,host.docker.internal}"
BUILD_MEMORY_CORE_IMAGE="${BUILD_MEMORY_CORE_IMAGE:-1}"
BUILD_PROXY_IMAGE="${BUILD_PROXY_IMAGE:-0}"
if [[ "$BUILD_MEMORY_CORE_IMAGE" != "0" && "$BUILD_MEMORY_CORE_IMAGE" != "1" ]] ||
   [[ "$BUILD_PROXY_IMAGE" != "0" && "$BUILD_PROXY_IMAGE" != "1" ]]; then
  echo "BUILD_MEMORY_CORE_IMAGE and BUILD_PROXY_IMAGE must be 0 or 1" >&2
  exit 1
fi

if [[ "$TDAI_DEPLOY_ROOT" != "$REPO_ROOT" ]]; then
  echo "TDAI_DEPLOY_ROOT must equal the repository root: $REPO_ROOT" >&2
  exit 1
fi

install -d -m 700 \
  "$REPO_ROOT/runtime/data/memory-core" \
  "$REPO_ROOT/runtime/data/memory-hub" \
  "$REPO_ROOT/runtime/data/memory-proxy" \
  "$REPO_ROOT/runtime/proxy-config" \
  "$REPO_ROOT/runtime/llm-proxy-config" \
  "$REPO_ROOT/runtime/secrets"
if [[ ! -e "$REPO_ROOT/runtime/secrets/github-token" ]]; then
  install -m 600 /dev/null "$REPO_ROOT/runtime/secrets/github-token"
fi
chmod 700 \
  "$REPO_ROOT/runtime" \
  "$REPO_ROOT/runtime/data" \
  "$REPO_ROOT/runtime/proxy-config" \
  "$REPO_ROOT/runtime/llm-proxy-config" \
  "$REPO_ROOT/runtime/secrets"
chmod 600 "$REPO_ROOT/runtime/secrets/github-token" "$ENV_FILE"

compose=(
  "$DOCKER_BIN" compose
  --env-file "$ENV_FILE"
  -f "$COMPOSE_FILE"
  -f "$MACOS_COMPOSE_FILE"
  -f "$PIPELINE_PAUSED_COMPOSE_FILE"
)

"$DOCKER_BIN" version >/dev/null
docker_build_args=()
if [[ "$BUILD_MEMORY_CORE_IMAGE" == "1" || "$BUILD_PROXY_IMAGE" == "1" ]]; then
  "$DOCKER_BIN" buildx version >/dev/null
  export DOCKER_BUILDKIT=1
  docker_build_args=(
    --build-arg "NPM_REGISTRY=$NPM_REGISTRY"
  )
  if [[ -n "$DOCKER_BUILD_HTTP_PROXY" ]]; then
    docker_build_args+=(
      --build-arg "HTTP_PROXY=$DOCKER_BUILD_HTTP_PROXY"
      --build-arg "HTTPS_PROXY=$DOCKER_BUILD_HTTP_PROXY"
      --build-arg "NO_PROXY=$DOCKER_BUILD_NO_PROXY"
    )
  fi
fi

if [[ "$BUILD_MEMORY_CORE_IMAGE" == "1" ]]; then
  tail -n +2 "$REPO_ROOT/MemoryCore/Dockerfile" | "$DOCKER_BIN" build \
    --file - \
    "${docker_build_args[@]}" \
    --tag "$MEMORY_CORE_IMAGE" \
    "$REPO_ROOT/MemoryCore"
elif ! "$DOCKER_BIN" image inspect "$MEMORY_CORE_IMAGE" >/dev/null 2>&1; then
  echo "Missing prebuilt Memory Core image: $MEMORY_CORE_IMAGE" >&2
  exit 1
fi

if [[ "$BUILD_PROXY_IMAGE" == "1" ]]; then
  tail -n +2 "$REPO_ROOT/MemoryProxy/Dockerfile" | "$DOCKER_BIN" build \
    --file - \
    "${docker_build_args[@]}" \
    --tag "$PROXY_IMAGE" \
    "$REPO_ROOT/MemoryProxy"
elif ! "$DOCKER_BIN" image inspect "$PROXY_IMAGE" >/dev/null 2>&1; then
  echo "Missing prebuilt Memory Proxy image: $PROXY_IMAGE" >&2
  exit 1
fi

if ! "$DOCKER_BIN" volume inspect "$MEMORY_CORE_VOLUME_NAME" >/dev/null 2>&1; then
  echo "Missing external Core volume: $MEMORY_CORE_VOLUME_NAME" >&2
  echo "Run deploy_config/migrate-macos-core-data.sh once before deployment." >&2
  exit 1
fi
volume_role="$("$DOCKER_BIN" volume inspect \
  --format '{{ index .Labels "io.tencentdb.agentmemory.role" }}' \
  "$MEMORY_CORE_VOLUME_NAME")"
if [[ "$volume_role" != "memory-core" ]]; then
  echo "Core volume has an invalid ownership label: $MEMORY_CORE_VOLUME_NAME" >&2
  exit 1
fi
if ! "$DOCKER_BIN" run --rm \
  --network none \
  --entrypoint sh \
  --volume "$MEMORY_CORE_VOLUME_NAME:/data:ro" \
  "$MEMORY_CORE_IMAGE" \
  -c 'test -s /data/vectors.db && test -f /data/.tdai-memory-volume-ready'; then
  echo "Core volume is not seeded and verified: $MEMORY_CORE_VOLUME_NAME" >&2
  exit 1
fi

"${compose[@]}" config --quiet
if [[ "${PULL_SHARED_IMAGES:-0}" == "1" ]]; then
  pull_services=(memory-hub)
  if [[ "$BUILD_PROXY_IMAGE" != "1" ]]; then
    pull_services+=(proxy)
  fi
  "${compose[@]}" pull "${pull_services[@]}"
fi
"${compose[@]}" up -d --remove-orphans

wait_for_health() {
  local name="$1"
  local url="$2"
  local attempt
  for attempt in $(seq 1 60); do
    if curl -fsS --connect-timeout 2 --max-time 5 "$url" >/dev/null; then
      echo "$name health check passed"
      return 0
    fi
    sleep 2
  done
  echo "$name health check failed: $url" >&2
  return 1
}

wait_for_container_health() {
  local container_name="$1"
  local attempt
  local status
  for attempt in $(seq 1 60); do
    status="$("$DOCKER_BIN" inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container_name" 2>/dev/null || true)"
    if [[ "$status" == "healthy" ]]; then
      echo "$container_name container health check passed"
      return 0
    fi
    if [[ "$status" == "exited" || "$status" == "dead" ]]; then
      echo "$container_name stopped before becoming healthy" >&2
      "$DOCKER_BIN" logs --tail 50 "$container_name" >&2 || true
      return 1
    fi
    sleep 2
  done
  echo "$container_name container health check failed" >&2
  "$DOCKER_BIN" logs --tail 50 "$container_name" >&2 || true
  return 1
}

wait_for_container_health "tdai-proxy-config-init"
wait_for_container_health "tdai-llm-proxy-config-init"
wait_for_container_health "tdai-llm-proxy"
wait_for_health "memory-core" "http://127.0.0.1:${MEMORY_CORE_PORT:-18420}/health"
ENV_FILE="$ENV_FILE" "$SCRIPT_DIR/init-admin.sh"
/usr/bin/python3 "$SCRIPT_DIR/init-mcp-test-scope.py" "$ENV_FILE"
wait_for_health "memory-panel" "http://127.0.0.1:${PANEL_PORT:-18125}/health"
wait_for_health "memory-knowledge" "http://127.0.0.1:${KNOWLEDGE_PORT:-18424}/health"
wait_for_health "memory-proxy" "http://127.0.0.1:${PROXY_PORT:-18096}/health"
/usr/bin/python3 "$SCRIPT_DIR/mcp-smoke.py" "$ENV_FILE"

core_mount="$("$DOCKER_BIN" inspect tdai-memory-core \
  --format '{{range .Mounts}}{{if eq .Destination "/data/tdai-memory"}}{{.Type}}:{{.Name}}{{end}}{{end}}')"
if [[ "$core_mount" != "volume:$MEMORY_CORE_VOLUME_NAME" ]]; then
  echo "Unexpected Core data mount: $core_mount" >&2
  exit 1
fi
echo "memory-core named volume check passed"

"${compose[@]}" ps
echo "TencentDB Agent Memory macOS stack and MCP smoke test passed."
