#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BASE_MEMORY_HUB_IMAGE="${BASE_MEMORY_HUB_IMAGE:-agentmemory/memory-hub:1.0.0}"
MEMORY_HUB_IMAGE="${MEMORY_HUB_IMAGE:-dreamlist/memory-hub:2.0.2-http-private}"
DIST_DIR="$SCRIPT_DIR/runtime/knowledge-dist"
ASKPASS_FILE="$SCRIPT_DIR/runtime/github-askpass.mjs"

[[ -f "$DIST_DIR/server.mjs" ]] || {
  echo "missing built Knowledge dist: $DIST_DIR/server.mjs" >&2
  exit 1
}
[[ -f "$ASKPASS_FILE" ]] || {
  echo "missing AskPass helper: $ASKPASS_FILE" >&2
  exit 1
}

docker image inspect "$BASE_MEMORY_HUB_IMAGE" >/dev/null
docker build \
  --build-arg "BASE_MEMORY_HUB_IMAGE=$BASE_MEMORY_HUB_IMAGE" \
  -f "$SCRIPT_DIR/Dockerfile.memory-hub-github-auth" \
  -t "$MEMORY_HUB_IMAGE" \
  "$SCRIPT_DIR"

docker image inspect "$MEMORY_HUB_IMAGE" \
  --format 'built image={{index .RepoTags 0}} id={{.Id}} size={{.Size}}'
