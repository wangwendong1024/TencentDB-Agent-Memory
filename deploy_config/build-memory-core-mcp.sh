#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE="${MEMORY_CORE_MCP_IMAGE:-dreamlist/memory-core:2.0.0-mcp}"

docker build \
  --file "$REPO_ROOT/MemoryCore/Dockerfile" \
  --tag "$IMAGE" \
  "$REPO_ROOT/MemoryCore"

printf 'built %s\n' "$IMAGE"
