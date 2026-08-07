#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "missing runtime env: $ENV_FILE" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${NPS_CLIENT_CONFIG:?NPS_CLIENT_CONFIG is required}"
: "${NPS_PANEL_TARGET:?NPS_PANEL_TARGET is required}"
: "${NPS_PANEL_SERVER_PORT:?NPS_PANEL_SERVER_PORT is required}"
: "${NPS_PROXY_TARGET:?NPS_PROXY_TARGET is required}"
: "${NPS_PROXY_SERVER_PORT:?NPS_PROXY_SERVER_PORT is required}"

NPS_CLIENT_SERVICE="${NPS_CLIENT_SERVICE:-npc.service}"
BEGIN_MARKER="# BEGIN DREAMLIST TEAM AGENT MEMORY NPS"
END_MARKER="# END DREAMLIST TEAM AGENT MEMORY NPS"

if [[ ! -f "$NPS_CLIENT_CONFIG" ]]; then
  echo "missing NPC configuration: $NPS_CLIENT_CONFIG" >&2
  exit 1
fi

for port in "$NPS_PANEL_SERVER_PORT" "$NPS_PROXY_SERVER_PORT"; do
  if [[ ! "$port" =~ ^[0-9]+$ ]] || ((port < 1 || port > 65535)); then
    echo "invalid NPS server port: $port" >&2
    exit 1
  fi
done

for target in "$NPS_PANEL_TARGET" "$NPS_PROXY_TARGET"; do
  if [[ ! "$target" =~ ^[^:[:space:]]+:[0-9]+$ ]]; then
    echo "invalid NPS target: $target" >&2
    exit 1
  fi
done

backup="${NPS_CLIENT_CONFIG}.bak.$(date +%Y%m%d%H%M%S)"
temp_file="$(mktemp)"
trap 'rm -f "$temp_file"' EXIT

cp -a "$NPS_CLIENT_CONFIG" "$backup"
awk -v begin="$BEGIN_MARKER" -v end="$END_MARKER" '
  $0 == begin { skipping = 1; next }
  $0 == end { skipping = 0; next }
  !skipping { print }
' "$NPS_CLIENT_CONFIG" > "$temp_file"

cat >> "$temp_file" <<EOF

$BEGIN_MARKER
[agent_memory_panel]
mode=tcp
target_addr=$NPS_PANEL_TARGET
server_port=$NPS_PANEL_SERVER_PORT

[agent_memory_proxy]
mode=tcp
target_addr=$NPS_PROXY_TARGET
server_port=$NPS_PROXY_SERVER_PORT
$END_MARKER
EOF

cat "$temp_file" > "$NPS_CLIENT_CONFIG"
systemctl restart "$NPS_CLIENT_SERVICE"
systemctl is-active --quiet "$NPS_CLIENT_SERVICE"

echo "NPS mappings installed; backup: $backup"
