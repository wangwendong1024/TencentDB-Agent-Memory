#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
ADMIN_KEY_FILE="${ADMIN_KEY_FILE:-$SCRIPT_DIR/.admin-key}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "missing runtime env: $ENV_FILE" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

core_port="${MEMORY_CORE_PORT:-18420}"
admin_username="${MEMORY_CORE_ADMIN_USERNAME:-admin}"
gateway_key="${MEMORY_CORE_GATEWAY_API_KEY:-}"

mkdir -p "$(dirname "$ADMIN_KEY_FILE")"
umask 077

if [[ -s "$ADMIN_KEY_FILE" ]]; then
  admin_key="$(cat "$ADMIN_KEY_FILE")"
  needs_initialization=0
else
  random_part="$(openssl rand -base64 48 | LC_ALL=C tr -dc 'A-Za-z0-9' | head -c 32)"
  admin_key="sk-mem-${random_part}"
  needs_initialization=1
fi

headers=(-H "Content-Type: application/json" -H "x-tdai-service-id: default")
if [[ -n "$gateway_key" ]]; then
  headers+=(-H "Authorization: Bearer ${gateway_key}")
fi

tmp_body="$(mktemp)"
trap 'rm -f "$tmp_body"' EXIT

if ((needs_initialization)); then
  payload="$(printf '{\"username\":\"%s\",\"user_key\":\"%s\"}' "$admin_username" "$admin_key")"
  status="$(curl -sS -o "$tmp_body" -w '%{http_code}' --max-time 15 \
    -X POST "${headers[@]}" \
    "http://127.0.0.1:${core_port}/v3/internal/meta/user/init-admin" \
    -d "$payload")"

  if [[ "$status" != "200" ]]; then
    echo "init-admin failed with HTTP $status" >&2
    exit 1
  fi

  printf '%s' "$admin_key" > "$ADMIN_KEY_FILE"
  chmod 600 "$ADMIN_KEY_FILE"
fi

verify_status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 \
  -X POST "${headers[@]}" \
  "http://127.0.0.1:${core_port}/v3/meta/auth/verify" \
  -d "$(printf '{\"user_key\":\"%s\"}' "$admin_key")")"

if [[ "$verify_status" != "200" ]]; then
  echo "admin key verification failed with HTTP $verify_status" >&2
  exit 1
fi

echo "admin initialization verified; key stored at $ADMIN_KEY_FILE"
