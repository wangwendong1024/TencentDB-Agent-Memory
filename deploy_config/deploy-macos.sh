#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"
DOCKER_BIN="${DOCKER_BIN:-/usr/local/bin/docker}"
COMPOSE_FILE="$SCRIPT_DIR/docker-compose.yml"
MACOS_COMPOSE_FILE="$SCRIPT_DIR/docker-compose.macos.yml"
PIPELINE_PAUSED_COMPOSE_FILE="$SCRIPT_DIR/docker-compose.pipeline-paused.yml"

usage() {
  printf 'Usage: %s [--pipeline-paused] [--restore-pipeline-recovery]\n' "${0##*/}"
  printf '%s\n' \
    'Default: run the L1/L2/L3 pipeline worker.' \
    '  --pipeline-paused  Emergency hold: keep APIs available without consuming pipeline tasks.' \
    '  --restore-pipeline-recovery  Snapshot the old Core, stop it, restore its saved L1 scopes offline,' \
    '                               then recreate Core paused. Requires --pipeline-paused.'
}

pipeline_mode="running"
restore_pipeline_recovery="false"
for arg in "$@"; do
  case "$arg" in
    --pipeline-paused)
      if [[ "$pipeline_mode" == "paused" ]]; then
        echo "Duplicate argument: $arg" >&2
        exit 2
      fi
      pipeline_mode="paused"
      ;;
    --restore-pipeline-recovery)
      if [[ "$restore_pipeline_recovery" == "true" ]]; then
        echo "Duplicate argument: $arg" >&2
        exit 2
      fi
      restore_pipeline_recovery="true"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done
if [[ "$restore_pipeline_recovery" == "true" && "$pipeline_mode" != "paused" ]]; then
  echo "--restore-pipeline-recovery requires --pipeline-paused" >&2
  exit 2
fi
readonly pipeline_mode
readonly restore_pipeline_recovery

is_sha256_image_id() {
  local image_id="$1"
  local digest
  [[ "${#image_id}" -eq 71 ]] || return 1
  case "$image_id" in
    sha256:*) digest="${image_id#sha256:}" ;;
    *) return 1 ;;
  esac
  case "$digest" in
    *[!0-9a-f]*) return 1 ;;
  esac
  return 0
}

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

if [[ "$pipeline_mode" == "paused" ]]; then
  export PIPELINE_WORKER_PAUSED=true
else
  # Override legacy .env values so every normal deployment resumes the worker.
  export PIPELINE_WORKER_PAUSED=false
fi
# These are deployment invariants, not sticky operator toggles. Ordinary L1
# tails must keep draining, while recovery successors always require a fresh,
# explicit approval instead of being released by an unattended restart.
export PIPELINE_L1_AUTO_DRAIN=true
export PIPELINE_RECOVERY_AUTO_RESUME=false

: "${TDAI_DEPLOY_ROOT:?TDAI_DEPLOY_ROOT is required}"
: "${MEMORY_CORE_IMAGE:?MEMORY_CORE_IMAGE is required}"
: "${MEMORY_CORE_VOLUME_NAME:?MEMORY_CORE_VOLUME_NAME is required}"
: "${PROXY_IMAGE:?PROXY_IMAGE is required}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"
DOCKER_BUILD_HTTP_PROXY="${DOCKER_BUILD_HTTP_PROXY:-http://host.docker.internal:17899}"
DOCKER_BUILD_NO_PROXY="${DOCKER_BUILD_NO_PROXY:-localhost,127.0.0.1,host.docker.internal}"
BUILD_MEMORY_CORE_IMAGE="${BUILD_MEMORY_CORE_IMAGE:-1}"
BUILD_PROXY_IMAGE="${BUILD_PROXY_IMAGE:-0}"
PIPELINE_RECOVERY_MAX_SESSIONS="${PIPELINE_RECOVERY_MAX_SESSIONS:-50}"
PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS="${PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS:-5}"
PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS="${PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS:-15}"
PIPELINE_RECOVERY_SNAPSHOT_INTERVAL_SECONDS="${PIPELINE_RECOVERY_SNAPSHOT_INTERVAL_SECONDS:-2}"
if [[ "$BUILD_MEMORY_CORE_IMAGE" != "0" && "$BUILD_MEMORY_CORE_IMAGE" != "1" ]] ||
   [[ "$BUILD_PROXY_IMAGE" != "0" && "$BUILD_PROXY_IMAGE" != "1" ]]; then
  echo "BUILD_MEMORY_CORE_IMAGE and BUILD_PROXY_IMAGE must be 0 or 1" >&2
  exit 1
fi
case "$PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS:$PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS:$PIPELINE_RECOVERY_SNAPSHOT_INTERVAL_SECONDS" in
  *[!0-9:]*)
    echo "Pipeline recovery snapshot timing values must be positive integers" >&2
    exit 1
    ;;
esac
if (( PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS < 1
   || PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS > 300
   || PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS < 2
   || PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS > 100
   || PIPELINE_RECOVERY_SNAPSHOT_INTERVAL_SECONDS < 1
   || PIPELINE_RECOVERY_SNAPSHOT_INTERVAL_SECONDS > 60 )); then
  echo "Pipeline recovery snapshot timing values are outside the safe bounds" >&2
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
)
if [[ "$pipeline_mode" == "paused" ]]; then
  compose+=( -f "$PIPELINE_PAUSED_COMPOSE_FILE" )
fi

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

if [[ "$restore_pipeline_recovery" == "true" ]]; then
  case "$MEMORY_CORE_VOLUME_NAME" in
    *[!A-Za-z0-9_.-]*) echo "Invalid Core volume name for recovery target pin" >&2; exit 1 ;;
  esac
  recovery_target_dir="$REPO_ROOT/runtime/recovery-targets"
  recovery_target_file="$recovery_target_dir/$MEMORY_CORE_VOLUME_NAME.image-id"
  install -d -m 700 "$recovery_target_dir"
  if [[ -s "$recovery_target_file" ]]; then
    pinned_recovery_image_id="$(<"$recovery_target_file")"
    if ! is_sha256_image_id "$pinned_recovery_image_id"; then
      echo "Malformed pinned recovery target: $recovery_target_file" >&2
      exit 1
    fi
    if ! "$DOCKER_BIN" image inspect "$pinned_recovery_image_id" >/dev/null 2>&1; then
      echo "Pinned recovery target image is missing: $pinned_recovery_image_id" >&2
      exit 1
    fi
    export MEMORY_CORE_IMAGE="$pinned_recovery_image_id"
    echo "Reusing pinned immutable recovery target: $pinned_recovery_image_id"
  else
    if [[ "$BUILD_MEMORY_CORE_IMAGE" == "1" ]]; then
      # A pre-existing mutable tag may still reference the old Core. The first
      # bridge always rebuilds it, then pins the resulting digest for retries.
      tail -n +2 "$REPO_ROOT/MemoryCore/Dockerfile" | "$DOCKER_BIN" build \
        --file - \
        "${docker_build_args[@]}" \
        --tag "$MEMORY_CORE_IMAGE" \
        "$REPO_ROOT/MemoryCore"
    elif ! "$DOCKER_BIN" image inspect "$MEMORY_CORE_IMAGE" >/dev/null 2>&1; then
      echo "Missing prebuilt Memory Core image: $MEMORY_CORE_IMAGE" >&2
      exit 1
    fi
    pinned_recovery_image_id="$("$DOCKER_BIN" image inspect --format '{{.Id}}' "$MEMORY_CORE_IMAGE")"
    if ! is_sha256_image_id "$pinned_recovery_image_id"; then
      echo "Docker returned an invalid recovery target image ID" >&2
      exit 1
    fi
    recovery_target_tmp="$recovery_target_file.tmp-$$"
    printf '%s\n' "$pinned_recovery_image_id" >"$recovery_target_tmp"
    chmod 600 "$recovery_target_tmp"
    mv -f "$recovery_target_tmp" "$recovery_target_file"
    chmod 600 "$recovery_target_file"
    export MEMORY_CORE_IMAGE="$pinned_recovery_image_id"
    echo "Pinned immutable recovery target: $pinned_recovery_image_id"
  fi
elif [[ "$BUILD_MEMORY_CORE_IMAGE" == "1" ]]; then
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

if [[ "$restore_pipeline_recovery" == "true" ]]; then
  target_core_image_id="$("$DOCKER_BIN" image inspect --format '{{.Id}}' "$MEMORY_CORE_IMAGE")"
  if ! is_sha256_image_id "$target_core_image_id" \
     || [[ "$target_core_image_id" != "$pinned_recovery_image_id" ]]; then
    echo "Pinned recovery target no longer resolves to its immutable image ID" >&2
    exit 1
  fi
  # Compose must recreate from the exact audited digest even if another
  # process retags MEMORY_CORE_IMAGE while the offline transaction is running.
  export MEMORY_CORE_IMAGE="$target_core_image_id"
  "$DOCKER_BIN" run --rm \
    --network none \
    --entrypoint sh \
    "$target_core_image_id" \
    -c 'command -v tar >/dev/null && test -r /app/scripts/restore-pipeline-recovery.mjs && test -r /app/scripts/pipeline-recovery-volume-check.mjs && test -r /app/scripts/pipeline-recovery-status.mjs && test -r /app/scripts/release-pipeline-recovery.mjs'

  recovery_status_json="$("$DOCKER_BIN" run --rm \
    --network none \
    --entrypoint node \
    --env TDAI_DATA_DIR=/data/tdai-memory \
    --volume "$MEMORY_CORE_VOLUME_NAME:/data/tdai-memory:ro" \
    "$target_core_image_id" \
    /app/scripts/pipeline-recovery-status.mjs)"
  recovery_json_field() {
    RECOVERY_STATUS_JSON="$recovery_status_json" /usr/bin/python3 -c \
      'import json, os, sys; value=json.loads(os.environ["RECOVERY_STATUS_JSON"]).get(sys.argv[1]); print("true" if value is True else "false" if value is False else "" if value is None else value)' \
      "$1"
  }
  recovery_manifest_exists="$(recovery_json_field manifestExists)"
  recovery_receipt_valid="$(recovery_json_field receiptValid)"
  recovery_deployment_complete="$(recovery_json_field deploymentComplete)"
  receipt_source_image_id="$(recovery_json_field sourceImageId)"
  receipt_target_image_id="$(recovery_json_field targetImageId)"
  manifest_source_image_id="$(recovery_json_field manifestSourceImageId)"
  manifest_target_image_id="$(recovery_json_field manifestTargetImageId)"
  source_core_image_id="unknown"
  core_exists="false"
  core_running="false"
  initial_live_snapshot="false"

  if [[ "$recovery_receipt_valid" == "true" && "$receipt_target_image_id" != "$target_core_image_id" ]]; then
    echo "Recovery target image digest drifted after the receipt was created" >&2
    exit 1
  fi
  if [[ -n "$manifest_target_image_id" && "$manifest_target_image_id" != "unknown" \
     && "$manifest_target_image_id" != "$target_core_image_id" ]]; then
    echo "Recovery target image digest drifted after the manifest was created" >&2
    exit 1
  fi
  if [[ "$recovery_deployment_complete" == "true" ]]; then
    echo "Refusing a second bridge after this recovery deployment completed" >&2
    echo "Use the durable pipeline state or an explicit reviewed recovery-release workflow instead" >&2
    exit 1
  fi

  if "$DOCKER_BIN" inspect tdai-memory-core >/dev/null 2>&1; then
    core_exists="true"
    source_core_image_id="$("$DOCKER_BIN" inspect --format '{{.Image}}' tdai-memory-core)"
    core_running="$("$DOCKER_BIN" inspect --format '{{.State.Running}}' tdai-memory-core)"
    if [[ "$source_core_image_id" == "$target_core_image_id" ]]; then
      if [[ "$recovery_receipt_valid" != "true" || "$receipt_target_image_id" != "$target_core_image_id" ]]; then
        echo "Target Core exists but no matching applied recovery receipt can resume it" >&2
        exit 1
      fi
      source_core_image_id="${receipt_source_image_id:-unknown}"
      echo "Resuming a previously applied recovery deployment"
    elif [[ "$core_running" == "true" ]]; then
      initial_live_snapshot="true"
    elif [[ "$recovery_manifest_exists" != "true" ]]; then
      echo "Old Core is stopped and no pending recovery manifest exists" >&2
      exit 1
    elif [[ -n "$manifest_source_image_id" && "$manifest_source_image_id" != "unknown" \
         && "$manifest_source_image_id" != "$source_core_image_id" ]]; then
      echo "Stopped source Core image does not match the recovery manifest" >&2
      exit 1
    else
      echo "Resuming offline pipeline recovery from the existing pending manifest"
    fi
  elif [[ "$recovery_receipt_valid" == "true" \
       && "$recovery_deployment_complete" != "true" \
       && "$receipt_target_image_id" == "$target_core_image_id" ]]; then
    source_core_image_id="${receipt_source_image_id:-unknown}"
    echo "Resuming applied recovery after an interrupted Core replacement"
  elif [[ "$recovery_manifest_exists" == "true" \
       && -n "$manifest_source_image_id" \
       && "$manifest_source_image_id" != "unknown" \
       && "$manifest_target_image_id" == "$target_core_image_id" ]]; then
    source_core_image_id="$manifest_source_image_id"
    echo "Resuming pending offline recovery after the source container disappeared"
  else
    echo "Cannot recover pipeline state: Core is absent and no resumable receipt exists" >&2
    exit 1
  fi

  recovery_failure_cleanup() {
    local status="$?"
    trap - ERR
    if [[ "$("$DOCKER_BIN" inspect --format '{{.State.Running}}' tdai-memory-core 2>/dev/null || true)" == "true" ]]; then
      echo "Recovery preflight failed; restarting the quiesced ingress" >&2
      "${compose[@]}" up -d --no-deps memory-hub proxy || true
    else
      echo "Recovery stopped after Core shutdown; rerun the same guarded command to resume offline" >&2
    fi
    exit "$status"
  }
  trap recovery_failure_cleanup ERR

  if [[ "$core_running" == "true" ]]; then
    current_pipeline_paused="$("$DOCKER_BIN" inspect --format \
      '{{range .Config.Env}}{{if eq . "PIPELINE_WORKER_PAUSED=true"}}true{{end}}{{end}}' \
      tdai-memory-core)"
    if [[ "$current_pipeline_paused" != "true" ]]; then
      echo "Refusing recovery while the current Core is not explicitly pipeline-paused" >&2
      exit 1
    fi
  fi

  # Quiesce normal ingress first. Hook clients retain failed deliveries in
  # their local durable queue, so this short outage does not discard input.
  "${compose[@]}" stop memory-hub proxy

  if [[ "$initial_live_snapshot" == "true" ]]; then
    # The old image predates the recovery helper. Selecting every durable L0
    # scope covers process-local timers and buffers that status cannot expose.
    "$DOCKER_BIN" cp \
      "$REPO_ROOT/MemoryCore/scripts/snapshot-pipeline-recovery.mjs" \
      tdai-memory-core:/tmp/snapshot-pipeline-recovery.mjs
    echo "Waiting ${PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS}s for ingress tail writes to settle"
    sleep "$PIPELINE_RECOVERY_SNAPSHOT_SETTLE_SECONDS"
    snapshot_previous=""
    snapshot_stable="false"
    snapshot_attempt=1
    while (( snapshot_attempt <= PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS )); do
      if (( snapshot_attempt > 1 )); then
        sleep "$PIPELINE_RECOVERY_SNAPSHOT_INTERVAL_SECONDS"
      fi
      snapshot_current="$("$DOCKER_BIN" exec \
        --env "PIPELINE_RECOVERY_SOURCE_IMAGE_ID=$source_core_image_id" \
        --env "PIPELINE_RECOVERY_TARGET_IMAGE_ID=$target_core_image_id" \
        --env "PIPELINE_RECOVERY_MAX_SESSIONS=$PIPELINE_RECOVERY_MAX_SESSIONS" \
        tdai-memory-core node /tmp/snapshot-pipeline-recovery.mjs)"
      snapshot_selected_count="$(SNAPSHOT_CURRENT="$snapshot_current" \
        PIPELINE_RECOVERY_MAX_SESSIONS="$PIPELINE_RECOVERY_MAX_SESSIONS" \
        /usr/bin/python3 -c \
          'import json, os, sys; value=json.loads(os.environ["SNAPSHOT_CURRENT"]); fingerprint=value.get("consistencyFingerprint"); selected=value.get("selectedSessionCount"); limit=int(os.environ["PIPELINE_RECOVERY_MAX_SESSIONS"]); ok=isinstance(fingerprint, str) and bool(fingerprint) and isinstance(selected, int) and not isinstance(selected, bool) and 0 <= selected <= limit; print(selected) if ok else sys.exit("recovery snapshot is malformed or exceeds the approved session limit")')"
      printf 'Recovery snapshot stabilization attempt %d/%d: captured %s scopes\n' \
        "$snapshot_attempt" "$PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS" "$snapshot_selected_count"
      if [[ -n "$snapshot_previous" ]] && \
         SNAPSHOT_PREVIOUS="$snapshot_previous" SNAPSHOT_CURRENT="$snapshot_current" \
           /usr/bin/python3 -c \
             'import json, os, sys; a=json.loads(os.environ["SNAPSHOT_PREVIOUS"]); b=json.loads(os.environ["SNAPSHOT_CURRENT"]); sys.exit(0 if a["consistencyFingerprint"] == b["consistencyFingerprint"] else 1)'; then
        snapshot_stable="true"
        echo "Recovery snapshot stabilized on two consecutive samples"
        break
      fi
      if [[ -n "$snapshot_previous" ]]; then
        echo "Recovery snapshot still changing; waiting for another bounded sample"
      fi
      snapshot_previous="$snapshot_current"
      snapshot_attempt=$((snapshot_attempt + 1))
    done
    if [[ "$snapshot_stable" != "true" ]]; then
      echo "Recovery snapshot did not stabilize after ${PIPELINE_RECOVERY_SNAPSHOT_MAX_ATTEMPTS} attempts" >&2
      echo "Quiesce every direct MCP client and SSH tunnel that bypasses Hub/Proxy before retrying" >&2
      false
    fi
  fi
  if [[ "$core_exists" == "true" && "$core_running" == "true" ]]; then
    "${compose[@]}" stop memory-core
  fi

  if "$DOCKER_BIN" inspect tdai-memory-core >/dev/null 2>&1 \
     && [[ "$("$DOCKER_BIN" inspect --format '{{.State.Running}}' tdai-memory-core)" != "false" ]]; then
    echo "Memory Core did not stop cleanly" >&2
    exit 1
  fi
  volume_users="$("$DOCKER_BIN" ps \
    --filter "volume=$MEMORY_CORE_VOLUME_NAME" \
    --format '{{.Names}}')"
  if [[ -n "$volume_users" ]]; then
    echo "Refusing offline restore while a running container still mounts the Core volume" >&2
    printf '%s\n' "$volume_users" >&2
    exit 1
  fi

  volume_verify_json="$("$DOCKER_BIN" run --rm \
    --network none \
    --entrypoint node \
    --env PIPELINE_RECOVERY_OFFLINE=1 \
    --env TDAI_DATA_DIR=/data/tdai-memory \
    --volume "$MEMORY_CORE_VOLUME_NAME:/data/tdai-memory" \
    "$target_core_image_id" \
    /app/scripts/pipeline-recovery-volume-check.mjs)"
  printf '%s\n' "$volume_verify_json"

  recovery_status_json="$("$DOCKER_BIN" run --rm \
    --network none \
    --entrypoint node \
    --env TDAI_DATA_DIR=/data/tdai-memory \
    --volume "$MEMORY_CORE_VOLUME_NAME:/data/tdai-memory:ro" \
    "$target_core_image_id" \
    /app/scripts/pipeline-recovery-status.mjs)"
  recovery_receipt_valid="$(recovery_json_field receiptValid)"
  receipt_backup_path="$(recovery_json_field backupPath)"
  if [[ "$recovery_receipt_valid" == "true" ]]; then
    case "$receipt_backup_path" in
      "$REPO_ROOT"/runtime/recovery-backups/*/core-volume.tgz) ;;
      *) echo "Recovery receipt contains an unexpected backup path" >&2; exit 1 ;;
    esac
    test -s "$receipt_backup_path"
    test -s "$receipt_backup_path.sha256"
    shasum -a 256 -c "$receipt_backup_path.sha256" >/dev/null
    recovery_backup_path="$receipt_backup_path"
    echo "Existing offline Core volume backup re-verified: $recovery_backup_path"
  else
    backup_stamp="$(date -u +%Y%m%dT%H%M%SZ)"
    recovery_backup_dir="$REPO_ROOT/runtime/recovery-backups/$backup_stamp"
    recovery_backup_path="$recovery_backup_dir/core-volume.tgz"
    install -d -m 700 "$recovery_backup_dir"
    "$DOCKER_BIN" run --rm \
      --network none \
      --entrypoint sh \
      --volume "$MEMORY_CORE_VOLUME_NAME:/source:ro" \
      --volume "$recovery_backup_dir:/backup" \
      "$target_core_image_id" \
      -c 'tar -C /source -czf /backup/core-volume.tgz .'
    test -s "$recovery_backup_path"
    tar -tzf "$recovery_backup_path" >/dev/null
    shasum -a 256 "$recovery_backup_path" >"$recovery_backup_path.sha256"
    chmod 600 "$recovery_backup_path" "$recovery_backup_path.sha256"
    echo "Offline Core volume backup verified: $recovery_backup_path"
  fi

  # Core is now stopped, so it cannot race pipeline-state.json. Both dry-run
  # and apply execute in a network-isolated one-shot container against the
  # named volume. The apply path is atomic and guarded by its manifest ledger.
  recovery_runner=(
    "$DOCKER_BIN" run --rm
    --network none
    --entrypoint node
    --env PIPELINE_RECOVERY_OFFLINE=1
    --env "PIPELINE_RECOVERY_SOURCE_IMAGE_ID=$source_core_image_id"
    --env "PIPELINE_RECOVERY_TARGET_IMAGE_ID=$target_core_image_id"
    --env "PIPELINE_RECOVERY_BACKUP_PATH=$recovery_backup_path"
    --env "PIPELINE_RECOVERY_MAX_SESSIONS=$PIPELINE_RECOVERY_MAX_SESSIONS"
    --env TDAI_DATA_DIR=/data/tdai-memory
    --volume "$MEMORY_CORE_VOLUME_NAME:/data/tdai-memory"
    "$target_core_image_id"
    /app/scripts/restore-pipeline-recovery.mjs
  )
  restore_dry_json="$("${recovery_runner[@]}" --dry-run)"
  restore_apply_json="$("${recovery_runner[@]}")"
  restore_verify_json="$("${recovery_runner[@]}" --dry-run)"
  printf '%s\n' "$restore_dry_json" "$restore_apply_json" "$restore_verify_json"
  RESTORE_DRY_JSON="$restore_dry_json" \
  RESTORE_APPLY_JSON="$restore_apply_json" \
  RESTORE_VERIFY_JSON="$restore_verify_json" \
    /usr/bin/python3 -c \
      'import json, os, sys; d=json.loads(os.environ["RESTORE_DRY_JSON"]); a=json.loads(os.environ["RESTORE_APPLY_JSON"]); v=json.loads(os.environ["RESTORE_VERIFY_JSON"]); ok=d["manifestFingerprint"]==a["manifestFingerprint"]==v["manifestFingerprint"] and v["manifestAlreadyApplied"] is True and v["addedTasks"]==0 and bool(a.get("receiptPath")); sys.exit(0 if ok else "recovery receipt/ledger verification failed")'

  # Force the new Core image to consume the restored durable state while the
  # worker remains paused. The later full-stack up is then non-destructive.
  "${compose[@]}" up -d --no-deps --force-recreate memory-core
fi
"${compose[@]}" up -d --remove-orphans
if [[ "$restore_pipeline_recovery" == "true" ]]; then
  trap - ERR
fi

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

if [[ "$restore_pipeline_recovery" == "true" ]]; then
  actual_core_image_id="$("$DOCKER_BIN" inspect --format '{{.Image}}' tdai-memory-core)"
  if [[ "$actual_core_image_id" != "$target_core_image_id" ]]; then
    echo "Recovered Core image does not match the immutable target digest" >&2
    exit 1
  fi
  recovery_complete_json="$("$DOCKER_BIN" exec tdai-memory-core \
    node /app/scripts/pipeline-recovery-status.mjs --mark-deployment-complete)"
  printf '%s\n' "$recovery_complete_json"
  RECOVERY_COMPLETE_JSON="$recovery_complete_json" /usr/bin/python3 -c \
    'import json, os, sys; status=json.loads(os.environ["RECOVERY_COMPLETE_JSON"]); sys.exit(0 if status.get("receiptValid") is True and status.get("deploymentComplete") is True else "recovery deployment completion marker failed")'
fi

"${compose[@]}" ps
echo "TencentDB Agent Memory macOS stack and MCP smoke test passed."
