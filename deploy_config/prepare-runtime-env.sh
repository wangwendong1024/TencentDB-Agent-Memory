#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_FILE="${SOURCE_FILE:-$SCRIPT_DIR/.secret.source}"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"

if [[ ! -f "$SOURCE_FILE" ]]; then
  echo "missing secret source: $SOURCE_FILE" >&2
  exit 1
fi

mapfile -t values < <(sed '/^[[:space:]]*$/d' "$SOURCE_FILE")
if [[ ${#values[@]} -lt 3 ]]; then
  echo "secret source must contain base URL, model label, and API key" >&2
  exit 1
fi

base_url="${values[0]%/}"
api_key="${values[2]}"

umask 077
{
  printf '%s\n' 'MEMORY_CORE_IMAGE=agentmemory/memory-core:1.0.0'
  printf '%s\n' 'MEMORY_HUB_IMAGE=dreamlist/memory-hub:2.0.2-http-private'
  printf '%s\n' 'PROXY_IMAGE=agentmemory/memory-proxy:1.0.0'
  printf 'MEMORY_LLM_BASE_URL=%s\n' "$base_url"
  printf 'MEMORY_LLM_API_KEY=%s\n' "$api_key"
  printf '%s\n' 'MEMORY_LLM_MODEL=deepseek-v4-flash'
  printf '%s\n' 'MEMORY_LLM_PROTOCOL=openai'
  printf 'PROXY_UPSTREAM_URL=%s\n' "$base_url"
  printf 'PROXY_UPSTREAM_API_KEY=%s\n' "$api_key"
  printf '%s\n' 'PROXY_UPSTREAM_MODEL=deepseek-v4-flash'
  printf '%s\n' 'PUBLIC_BIND_ADDRESS=0.0.0.0'
  printf '%s\n' 'CORE_BIND_ADDRESS=127.0.0.1'
  printf '%s\n' 'KNOWLEDGE_BIND_ADDRESS=127.0.0.1'
  printf '%s\n' 'PANEL_PORT=18125'
  printf '%s\n' 'MEMORY_CORE_PORT=18420'
  printf '%s\n' 'KNOWLEDGE_PORT=18424'
  printf '%s\n' 'PROXY_PORT=18096'
  printf '%s\n' 'NPS_CLIENT_CONFIG=/home/bryanhong/npc/conf/npc.conf'
  printf '%s\n' 'NPS_CLIENT_SERVICE=npc.service'
  printf '%s\n' 'NPS_PANEL_TARGET=127.0.0.1:18125'
  printf '%s\n' 'NPS_PANEL_SERVER_PORT=18125'
  printf '%s\n' 'NPS_PROXY_TARGET=127.0.0.1:18096'
  printf '%s\n' 'NPS_PROXY_SERVER_PORT=18096'
  printf '%s\n' 'MEMORY_HUB_PROXY_PUBLIC_URL=http://101.42.43.99:18096'
  printf '%s\n' 'KNOWLEDGE_PUBLIC_BASE_URL=http://memory-hub:8424/v3'
  printf '%s\n' 'KNOWLEDGE_GITHUB_TOKEN_PATH=/dev/null'
  printf '%s\n' 'KNOWLEDGE_GITHUB_TOKEN_FILE='
  printf '%s\n' 'KNOWLEDGE_GIT_HTTP_TOKEN_PATH=/dev/null'
  printf '%s\n' 'KNOWLEDGE_GIT_HTTP_TOKEN_FILE='
  printf '%s\n' 'KNOWLEDGE_GIT_HTTP_AUTH_HOST='
  printf '%s\n' 'KNOWLEDGE_GIT_HTTP_USERNAME=oauth2'
  printf '%s\n' 'KNOWLEDGE_GIT_HTTP_VERSION=HTTP/1.1'
  printf '%s\n' 'KNOWLEDGE_GIT_HTTP_PROXY='
  printf '%s\n' 'KNOWLEDGE_SSRF_CHECK=on'
  printf '%s\n' 'KNOWLEDGE_HTTPS_PROXY=http://host.docker.internal:7897'
  printf '%s\n' 'KNOWLEDGE_AUTO_SYNC_ENABLED=true'
  printf '%s\n' 'KNOWLEDGE_AUTO_SYNC_SCAN_INTERVAL_MIN=1'
  printf '%s\n' 'KNOWLEDGE_AUTO_SYNC_MAX_CONCURRENT=3'
  printf '%s\n' 'TDAI_CORS_ORIGINS=http://10.163.1.176:18125,http://172.16.2.198:18125,http://192.168.22.58:18125,http://101.42.43.99:18125'
  printf '%s\n' 'TDAI_MCP_ENABLED=false'
  printf '%s\n' 'TDAI_MCP_ALLOWED_ORIGINS='
  printf '%s\n' 'TDAI_MCP_MAX_RESULT_CHARS=12000'
  printf '%s\n' 'MEMORY_CORE_GATEWAY_API_KEY='
  printf '%s\n' 'MEMORY_CORE_ADMIN_USERNAME=admin'
  printf '%s\n' 'MEMORY_LLM_MAX_TOKENS=32000'
  printf '%s\n' 'MEMORY_LLM_TIMEOUT_MS=300000'
  printf '%s\n' 'MEMORY_PROMPT_MODE=chat'
} > "$ENV_FILE"
chmod 600 "$ENV_FILE"

if command -v shred >/dev/null 2>&1; then
  shred -u "$SOURCE_FILE"
else
  rm -f "$SOURCE_FILE"
fi

required=(
  MEMORY_LLM_BASE_URL
  MEMORY_LLM_API_KEY
  MEMORY_LLM_MODEL
  PROXY_UPSTREAM_URL
  PROXY_UPSTREAM_API_KEY
  PROXY_UPSTREAM_MODEL
)
for key in "${required[@]}"; do
  if grep -q "^${key}=." "$ENV_FILE"; then
    echo "${key}=present"
  else
    echo "${key}=missing"
    exit 1
  fi
done
