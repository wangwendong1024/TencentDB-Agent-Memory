#!/usr/bin/env bash
set -euo pipefail
# Only recreate Core; preserve mounted data, other services, and recovery settings.
root=/Users/hackintosh/Documents/TencentDBAgentMemory
cd "$root/deploy_config"
set -a
source .env
set +a
export MEMORY_CORE_IMAGE="${1:?image tag required}"
export TDAI_DEPLOY_ROOT="$root"
/usr/local/bin/docker compose --project-name dreamlist-team-agent-memory --env-file .env -f docker-compose.yml -f docker-compose.macos.yml up -d --no-deps --no-build memory-core
