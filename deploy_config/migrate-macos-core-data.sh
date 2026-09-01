#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
DOCKER_BIN="${DOCKER_BIN:-/usr/local/bin/docker}"
SOURCE_DIR="$REPO_ROOT/runtime/data/memory-core"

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

if [[ "$TDAI_DEPLOY_ROOT" != "$REPO_ROOT" ]]; then
  echo "TDAI_DEPLOY_ROOT must equal the repository root: $REPO_ROOT" >&2
  exit 1
fi
if [[ ! -s "$SOURCE_DIR/vectors.db" ]]; then
  echo "Missing source database: $SOURCE_DIR/vectors.db" >&2
  exit 1
fi
if [[ "$("$DOCKER_BIN" inspect --format '{{.State.Running}}' tdai-memory-core 2>/dev/null || true)" == "true" ]]; then
  echo "Stop tdai-memory-core before migrating SQLite data." >&2
  exit 1
fi
if "$DOCKER_BIN" volume inspect "$MEMORY_CORE_VOLUME_NAME" >/dev/null 2>&1; then
  echo "Refusing to reuse an existing volume: $MEMORY_CORE_VOLUME_NAME" >&2
  exit 1
fi
if find "$SOURCE_DIR" -type f \( -name '*-wal' -o -name '*-shm' \) -print -quit | grep -q .; then
  echo "Source contains SQLite WAL/SHM sidecars; checkpoint and stop Core cleanly first." >&2
  exit 1
fi

db_count=0
while IFS= read -r db_path; do
  quick_check="$(/usr/bin/sqlite3 "file:$db_path?immutable=1" 'PRAGMA quick_check;')"
  if [[ "$quick_check" != "ok" ]]; then
    echo "Source database quick_check failed: ${db_path#"$SOURCE_DIR/"}" >&2
    exit 1
  fi
  db_count=$((db_count + 1))
done < <(find "$SOURCE_DIR" -type f -name '*.db' -print | sort)
if [[ "$db_count" -lt 1 ]]; then
  echo "No SQLite databases found in source." >&2
  exit 1
fi

"$DOCKER_BIN" volume create \
  --label io.tencentdb.agentmemory.role=memory-core \
  "$MEMORY_CORE_VOLUME_NAME" >/dev/null

"$DOCKER_BIN" run --rm \
  --network none \
  --entrypoint sh \
  --volume "$SOURCE_DIR:/source:ro" \
  --volume "$MEMORY_CORE_VOLUME_NAME:/target" \
  "$MEMORY_CORE_IMAGE" \
  -c '
    set -eu
    test -z "$(find /target -mindepth 1 -maxdepth 1 -print -quit)"
    cp -a /source/. /target/
    sync

    cd /source
    find . -type f -print0 | sort -z | xargs -0 sha256sum > /tmp/source.sha256
    source_count="$(wc -l < /tmp/source.sha256 | tr -d " ")"
    source_bytes="$(find . -type f -printf "%s\n" | awk "{ total += \$1 } END { print total + 0 }")"

    cd /target
    find . -type f -print0 | sort -z | xargs -0 sha256sum > /tmp/target.sha256
    target_count="$(wc -l < /tmp/target.sha256 | tr -d " ")"
    target_bytes="$(find . -type f -printf "%s\n" | awk "{ total += \$1 } END { print total + 0 }")"

    test "$source_count" = "$target_count"
    test "$source_bytes" = "$target_bytes"
    diff -u /tmp/source.sha256 /tmp/target.sha256
    printf "%s %s\n" "$target_count" "$target_bytes"
  '

target_quick_check="$("$DOCKER_BIN" run --rm \
  --network none \
  --entrypoint node \
  --volume "$MEMORY_CORE_VOLUME_NAME:/data" \
  "$MEMORY_CORE_IMAGE" \
  -e '
    const { readdirSync } = require("node:fs");
    const { join } = require("node:path");
    const { DatabaseSync } = require("node:sqlite");
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : entry.isFile() && entry.name.endsWith(".db") ? [full] : [];
    });
    const dbPaths = walk("/data");
    if (dbPaths.length === 0) throw new Error("no databases found");
    for (const dbPath of dbPaths) {
      const db = new DatabaseSync(dbPath);
      try {
        const row = db.prepare("PRAGMA quick_check").get();
        if (row.quick_check !== "ok") throw new Error("quick_check failed");
      } finally {
        db.close();
      }
    }
    process.stdout.write("ok");
  ')"
if [[ "$target_quick_check" != "ok" ]]; then
  echo "Target database quick_check failed." >&2
  exit 1
fi

"$DOCKER_BIN" run --rm \
  --network none \
  --entrypoint sh \
  --volume "$MEMORY_CORE_VOLUME_NAME:/data" \
  "$MEMORY_CORE_IMAGE" \
  -c 'printf "%s\n" verified-v1 > /data/.tdai-memory-volume-ready && sync'

echo "Core data migrated and verified in external volume: $MEMORY_CORE_VOLUME_NAME"
echo "Verified SQLite databases: $db_count"
