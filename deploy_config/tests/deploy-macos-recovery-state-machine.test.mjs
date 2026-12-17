import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_SCRIPT = path.resolve(TEST_DIR, "..", "deploy-macos.sh");
const BASH = process.platform === "win32"
  ? [
      process.env.GIT_BASH,
      "C:\\Program Files\\Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
    ].find((candidate) => candidate && existsSync(candidate))
  : "/bin/bash";
const TARGET_IMAGE_ID = `sha256:${"a".repeat(64)}`;
const SOURCE_IMAGE_ID = `sha256:${"b".repeat(64)}`;
const STALE_TARGET_IMAGE_ID = `sha256:${"c".repeat(64)}`;
const PREBUILD_TAG_IMAGE_ID = `sha256:${"d".repeat(64)}`;

function toBashPath(filePath) {
  if (process.platform !== "win32") return filePath;
  return filePath
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`);
}

function findPython() {
  if (process.env.PYTHON && path.isAbsolute(process.env.PYTHON)) {
    return process.env.PYTHON;
  }
  if (process.platform !== "win32") return "/usr/bin/python3";
  const found = spawnSync("where.exe", ["python.exe"], { encoding: "utf8" });
  assert.equal(found.status, 0, found.stderr || "python.exe was not found");
  const first = found.stdout.split(/\r?\n/).find(Boolean);
  assert.ok(first, "python.exe was not found");
  return first;
}

const FAKE_DOCKER = String.raw`#!/usr/bin/env bash
set -euo pipefail
: "\${FAKE_STATE_DIR:?}"
: "\${FAKE_LOG:?}"
: "\${FAKE_TARGET_IMAGE_ID:?}"

printf '%s\n' "$*" >>"$FAKE_LOG"

state_true() {
  [[ -f "$FAKE_STATE_DIR/$1" && "$(<"$FAKE_STATE_DIR/$1")" == "true" ]]
}

set_state() {
  printf '%s\n' "$2" >"$FAKE_STATE_DIR/$1"
}

emit_status() {
  local manifest=false receipt=false complete=false backup=''
  state_true manifest && manifest=true
  state_true receipt && receipt=true
  state_true complete && complete=true
  [[ -f "$FAKE_STATE_DIR/receipt-backup-path" ]] && backup="$(<"$FAKE_STATE_DIR/receipt-backup-path")"
  printf '{"manifestExists":%s,"receiptValid":%s,"deploymentComplete":%s,"sourceImageId":"%s","targetImageId":"%s","manifestSourceImageId":"%s","manifestTargetImageId":"%s","backupPath":"%s"}\n' \
    "$manifest" "$receipt" "$complete" \
    "\${FAKE_RECEIPT_SOURCE_IMAGE_ID:-}" "\${FAKE_RECEIPT_TARGET_IMAGE_ID:-}" \
    "\${FAKE_MANIFEST_SOURCE_IMAGE_ID:-}" "\${FAKE_MANIFEST_TARGET_IMAGE_ID:-}" \
    "$backup"
}

contains_arg() {
  local needle="$1" arg
  shift
  for arg in "$@"; do
    [[ "$arg" == "$needle" ]] && return 0
  done
  return 1
}

command_name="\${1:-}"
shift || true
case "$command_name" in
  version)
    exit 0
    ;;
  buildx)
    exit 0
    ;;
  build)
    set_state image-built true
    exit 0
    ;;
  image)
    if [[ "$*" == *"{{.Id}}"* ]]; then
      image_ref="\${!#}"
      if [[ "$image_ref" == "$FAKE_MUTABLE_TAG" ]] && ! state_true image-built; then
        printf '%s\n' "$FAKE_PREBUILD_TAG_IMAGE_ID"
      else
        printf '%s\n' "$FAKE_TARGET_IMAGE_ID"
      fi
    fi
    exit 0
    ;;
  volume)
    if [[ "$*" == *"io.tencentdb.agentmemory.role"* ]]; then
      printf '%s\n' memory-core
    fi
    exit 0
    ;;
  run)
    if [[ "$*" == *"pipeline-recovery-status.mjs"* ]]; then
      emit_status
      exit 0
    fi
    if [[ "$*" == *"pipeline-recovery-volume-check.mjs"* ]]; then
      printf '{"ok":true}\n'
      exit 0
    fi
    if [[ "$*" == *"restore-pipeline-recovery.mjs"* ]]; then
      already=false
      state_true receipt && already=true
      dry=false
      contains_arg --dry-run "$@" && dry=true
      backup=''
      for arg in "$@"; do
        case "$arg" in
          PIPELINE_RECOVERY_BACKUP_PATH=*) backup="\${arg#*=}" ;;
        esac
      done
      if [[ "$dry" == "false" && "$already" == "false" ]]; then
        set_state receipt true
        printf '%s\n' "$backup" >"$FAKE_STATE_DIR/receipt-backup-path"
      fi
      if [[ "$already" == "true" ]]; then
        printf '{"manifestFingerprint":"manifest-fingerprint","manifestAlreadyApplied":true,"addedTasks":0,"receiptPath":"/data/tdai-memory/.metadata/receipt.json"}\n'
      else
        printf '{"manifestFingerprint":"manifest-fingerprint","manifestAlreadyApplied":false,"addedTasks":3,"receiptPath":"/data/tdai-memory/.metadata/receipt.json"}\n'
      fi
      exit 0
    fi
    if [[ "$*" == *"tar -C /source -czf /backup/core-volume.tgz"* ]]; then
      backup_dir=''
      for arg in "$@"; do
        case "$arg" in
          *:/backup) backup_dir="\${arg%:/backup}" ;;
        esac
      done
      [[ -n "$backup_dir" ]]
      mkdir -p "$backup_dir"
      printf 'recovery-backup\n' >"$FAKE_STATE_DIR/archive-entry"
      tar -czf "$backup_dir/core-volume.tgz" -C "$FAKE_STATE_DIR" archive-entry
      exit 0
    fi
    exit 0
    ;;
  inspect)
    if ! state_true core-exists; then
      exit 1
    fi
    if [[ "$*" == *"{{.Image}}"* ]]; then
      cat "$FAKE_STATE_DIR/core-image"
    elif [[ "$*" == *"{{.State.Running}}"* ]]; then
      cat "$FAKE_STATE_DIR/core-running"
    elif [[ "$*" == *"PIPELINE_WORKER_PAUSED=true"* ]]; then
      state_true core-paused && printf 'true\n'
    elif [[ "$*" == *".State.Health"* ]]; then
      printf 'healthy\n'
    elif [[ "$*" == *".Mounts"* ]]; then
      printf 'volume:%s\n' "$FAKE_VOLUME_NAME"
    fi
    exit 0
    ;;
  cp)
    exit 0
    ;;
  exec)
    if [[ "$*" == *"snapshot-pipeline-recovery.mjs"* ]]; then
      set_state manifest true
      snapshot_count=0
      [[ -f "$FAKE_STATE_DIR/snapshot-count" ]] && snapshot_count="$(<"$FAKE_STATE_DIR/snapshot-count")"
      snapshot_count=$((snapshot_count + 1))
      set_state snapshot-count "$snapshot_count"
      case "\${FAKE_SNAPSHOT_MODE:-stable}" in
        changes-once)
          if (( snapshot_count == 1 )); then
            snapshot_fingerprint="moving-snapshot"
          else
            snapshot_fingerprint="stable-snapshot"
          fi
          ;;
        always-changing) snapshot_fingerprint="moving-snapshot-$snapshot_count" ;;
        *) snapshot_fingerprint="stable-snapshot" ;;
      esac
      printf '{"consistencyFingerprint":"%s","selectedSessionCount":3}\n' "$snapshot_fingerprint"
      exit 0
    fi
    if [[ "$*" == *"pipeline-recovery-status.mjs --mark-deployment-complete"* ]]; then
      if state_true fail-completion-once; then
        rm -f "$FAKE_STATE_DIR/fail-completion-once"
        exit 97
      fi
      set_state complete true
      printf '{"receiptValid":true,"deploymentComplete":true}\n'
      exit 0
    fi
    exit 0
    ;;
  ps)
    exit 0
    ;;
  compose)
    if contains_arg stop "$@" && contains_arg memory-core "$@"; then
      set_state core-running false
    fi
    if contains_arg up "$@"; then
      set_state core-exists true
      set_state core-running true
      set_state core-paused true
      set_state core-image "$FAKE_TARGET_IMAGE_ID"
    fi
    exit 0
    ;;
  logs)
    exit 0
    ;;
esac

printf 'unsupported fake docker command: %s %s\n' "$command_name" "$*" >&2
exit 90
`.replaceAll("\\${", "${");

async function writeExecutable(filePath, contents) {
  await writeFile(filePath, contents.replaceAll("\r\n", "\n"), "utf8");
  await chmod(filePath, 0o755);
}

async function setFlag(stateDir, name, value) {
  if (value === undefined || value === null || value === false) return;
  await writeFile(path.join(stateDir, name), `${value}\n`, "utf8");
}

async function prepareHarness(options = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "tdai-recovery-sm-"));
  const repoRoot = path.join(root, "repo");
  const deployDir = path.join(repoRoot, "deploy_config");
  const memoryCoreDir = path.join(repoRoot, "MemoryCore");
  const scriptsDir = path.join(memoryCoreDir, "scripts");
  const fakeBinDir = path.join(root, "bin");
  const stateDir = path.join(root, "state");
  const logPath = path.join(root, "docker.log");
  const fsLogPath = path.join(root, "filesystem.log");
  await Promise.all([
    mkdir(deployDir, { recursive: true }),
    mkdir(scriptsDir, { recursive: true }),
    mkdir(fakeBinDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);

  const python = findPython();
  const pythonShim = path.join(fakeBinDir, "python3");
  await writeExecutable(
    pythonShim,
    `#!/usr/bin/env bash\nexec "${toBashPath(python)}" "$@"\n`,
  );

  const source = (await readFile(SOURCE_SCRIPT, "utf8")).replaceAll("\r\n", "\n");
  const hardcodedPythonCalls = source.match(/\/usr\/bin\/python3/g) ?? [];
  assert.equal(hardcodedPythonCalls.length, 7, "update the test shim when Python call sites change");
  await writeExecutable(
    path.join(deployDir, "deploy-macos.sh"),
    source.replaceAll("/usr/bin/python3", toBashPath(pythonShim)),
  );

  await Promise.all([
    writeExecutable(path.join(deployDir, "init-admin.sh"), "#!/usr/bin/env bash\nexit 0\n"),
    writeFile(path.join(deployDir, "init-mcp-test-scope.py"), "pass\n", "utf8"),
    writeFile(path.join(deployDir, "mcp-smoke.py"), "pass\n", "utf8"),
    writeFile(path.join(deployDir, "docker-compose.yml"), "services: {}\n", "utf8"),
    writeFile(path.join(deployDir, "docker-compose.macos.yml"), "services: {}\n", "utf8"),
    writeFile(path.join(deployDir, "docker-compose.pipeline-paused.yml"), "services: {}\n", "utf8"),
    writeFile(path.join(memoryCoreDir, "Dockerfile"), "# syntax=docker/dockerfile:1\nFROM scratch\n", "utf8"),
    writeFile(path.join(scriptsDir, "snapshot-pipeline-recovery.mjs"), "// fake snapshot helper\n", "utf8"),
    writeFile(logPath, "", "utf8"),
    writeFile(fsLogPath, "", "utf8"),
  ]);

  const fakeDocker = path.join(fakeBinDir, "docker");
  const bashEnv = path.join(fakeBinDir, "bash-env");
  await writeExecutable(fakeDocker, FAKE_DOCKER);
  await writeExecutable(path.join(fakeBinDir, "curl"), "#!/usr/bin/env bash\nexit 0\n");
  await writeExecutable(path.join(fakeBinDir, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
  await writeExecutable(path.join(fakeBinDir, "chmod"), "#!/usr/bin/env bash\nexit 0\n");
  await writeExecutable(path.join(fakeBinDir, "install"), String.raw`#!/usr/bin/env bash
set -euo pipefail
directory_mode=false
for arg in "$@"; do
  [[ "$arg" == "-d" ]] && directory_mode=true
done
if [[ "$directory_mode" == "true" ]]; then
  for arg in "$@"; do
    case "$arg" in
      -d|-m|700|600) ;;
      *) mkdir -p "$arg" ;;
    esac
  done
else
  destination="\${!#}"
  mkdir -p "$(dirname "$destination")"
  : >"$destination"
fi
`);
  await writeFile(bashEnv, String.raw`install() {
  local directory_mode=false arg destination
  for arg in "$@"; do
    [[ "$arg" == "-d" ]] && directory_mode=true
  done
  if [[ "$directory_mode" == "true" ]]; then
    for arg in "$@"; do
      case "$arg" in
        -d|-m|700|600) ;;
        *) mkdir -p "$arg" ;;
      esac
    done
  else
    destination="\${!#}"
    mkdir -p "$(dirname "$destination")"
    : >"$destination"
  fi
}
chmod() {
  printf '%s\n' "$*" >>"$FAKE_FS_LOG"
  return 0
}
curl() { return 0; }
sleep() { return 0; }
shasum() {
  # macOS ships shasum. Fall back to coreutils on hosts without it.
  if type -P shasum >/dev/null 2>&1; then
    command shasum "$@"
    return $?
  fi
  if [[ "\${1:-}" == "-a" ]]; then shift 2; fi
  command sha256sum "$@"
}
`.replaceAll("\\${", "${"), "utf8");

  const targetImageId = options.targetImageId ?? TARGET_IMAGE_ID;
  const sourceImageId = options.sourceImageId ?? SOURCE_IMAGE_ID;
  const prebuildTagImageId = options.prebuildTagImageId ?? targetImageId;
  const manifestTargetImageId = options.manifestTargetImageId ?? targetImageId;
  const manifestSourceImageId = options.manifestSourceImageId ?? sourceImageId;
  const receiptTargetImageId = options.receiptTargetImageId ?? targetImageId;
  const receiptSourceImageId = options.receiptSourceImageId ?? sourceImageId;
  const volumeName = "tdai-memory-core-test-volume";

  if (options.coreExists !== false) {
    await setFlag(stateDir, "core-exists", "true");
    await setFlag(stateDir, "core-running", options.coreRunning === false ? "false" : "true");
    await setFlag(stateDir, "core-paused", options.corePaused === false ? "false" : "true");
    await setFlag(stateDir, "core-image", options.coreImageId ?? sourceImageId);
  }
  await setFlag(stateDir, "manifest", options.manifestExists);
  await setFlag(stateDir, "receipt", options.receiptValid);
  await setFlag(stateDir, "complete", options.deploymentComplete);
  await setFlag(stateDir, "fail-completion-once", options.failCompletionOnce);

  let receiptBackupPath = "";
  if (options.receiptValid) {
    const backupDir = path.join(repoRoot, "runtime", "recovery-backups", "existing");
    const backupPath = path.join(backupDir, "core-volume.tgz");
    const bytes = Buffer.from("existing-verified-recovery-backup\n", "utf8");
    await mkdir(backupDir, { recursive: true });
    await writeFile(backupPath, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    receiptBackupPath = toBashPath(backupPath);
    await writeFile(`${backupPath}.sha256`, `${digest}  ${receiptBackupPath}\n`, "utf8");
    await writeFile(path.join(stateDir, "receipt-backup-path"), `${receiptBackupPath}\n`, "utf8");
  }

  const repoBashPath = toBashPath(repoRoot);
  const recoveryTargetDir = path.join(repoRoot, "runtime", "recovery-targets");
  const recoveryTargetFile = path.join(recoveryTargetDir, `${volumeName}.image-id`);
  if (options.pinnedImageId !== undefined) {
    await mkdir(recoveryTargetDir, { recursive: true });
    await writeFile(recoveryTargetFile, `${options.pinnedImageId}\n`, "utf8");
  }
  const envFile = path.join(deployDir, ".env");
  await writeFile(envFile, [
    `TDAI_DEPLOY_ROOT='${repoBashPath}'`,
    "MEMORY_CORE_IMAGE='tdai-memory-core:test'",
    `MEMORY_CORE_VOLUME_NAME='${volumeName}'`,
    "PROXY_IMAGE='tdai-memory-proxy:test'",
    `BUILD_MEMORY_CORE_IMAGE=${options.buildMemoryCoreImage ? "1" : "0"}`,
    "BUILD_PROXY_IMAGE=0",
    "PULL_SHARED_IMAGES=0",
    "PIPELINE_RECOVERY_MAX_SESSIONS=10",
    "",
  ].join("\n"), "utf8");

  const run = () => spawnSync(
    BASH,
    [toBashPath(path.join(deployDir, "deploy-macos.sh")), "--pipeline-paused", "--restore-pipeline-recovery"],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        PATH: `${toBashPath(fakeBinDir)}:/usr/bin:/bin`,
        BASH_ENV: toBashPath(bashEnv),
        DOCKER_BIN: toBashPath(fakeDocker),
        ENV_FILE: toBashPath(envFile),
        FAKE_STATE_DIR: toBashPath(stateDir),
        FAKE_LOG: toBashPath(logPath),
        FAKE_FS_LOG: toBashPath(fsLogPath),
        FAKE_TARGET_IMAGE_ID: targetImageId,
        FAKE_PREBUILD_TAG_IMAGE_ID: prebuildTagImageId,
        FAKE_MUTABLE_TAG: "tdai-memory-core:test",
        FAKE_VOLUME_NAME: volumeName,
        FAKE_MANIFEST_SOURCE_IMAGE_ID: manifestSourceImageId,
        FAKE_MANIFEST_TARGET_IMAGE_ID: manifestTargetImageId,
        FAKE_RECEIPT_SOURCE_IMAGE_ID: receiptSourceImageId,
        FAKE_RECEIPT_TARGET_IMAGE_ID: receiptTargetImageId,
        FAKE_RECEIPT_BACKUP_PATH: receiptBackupPath,
        FAKE_SNAPSHOT_MODE: options.snapshotMode ?? "stable",
      },
      encoding: "utf8",
      timeout: 15_000,
    },
  );

  return {
    root,
    run,
    stateDir,
    recoveryTargetFile,
    async logLines() {
      return (await readFile(logPath, "utf8")).split(/\r?\n/).filter(Boolean);
    },
    async fsLogLines() {
      return (await readFile(fsLogPath, "utf8")).split(/\r?\n/).filter(Boolean);
    },
  };
}

async function withHarness(options, verify) {
  const harness = await prepareHarness(options);
  try {
    const result = harness.run();
    await verify(result, await harness.logLines());
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
}

function assertSucceeded(result) {
  assert.equal(result.signal, null, result.stderr || "deploy was terminated");
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function indexOfLine(lines, fragment) {
  const index = lines.findIndex((line) => line.includes(fragment));
  assert.notEqual(index, -1, `missing command containing ${JSON.stringify(fragment)}\n${lines.join("\n")}`);
  return index;
}

function indexOfOfflineRunner(lines, scriptName) {
  const index = lines.findIndex((line) => (
    line.includes("PIPELINE_RECOVERY_OFFLINE=1") && line.includes(scriptName)
  ));
  assert.notEqual(index, -1, `missing offline runner for ${scriptName}\n${lines.join("\n")}`);
  return index;
}

test("first bridge rebuilds an existing mutable tag, pins mode 600, and retry reuses the digest", { skip: !BASH }, async () => {
  const harness = await prepareHarness({
    buildMemoryCoreImage: true,
    prebuildTagImageId: PREBUILD_TAG_IMAGE_ID,
    failCompletionOnce: true,
    coreExists: true,
    coreRunning: true,
    corePaused: true,
    coreImageId: SOURCE_IMAGE_ID,
  });
  try {
    const first = harness.run();
    assert.equal(first.status, 97, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, new RegExp(`Pinned immutable recovery target: ${TARGET_IMAGE_ID}`));
    const firstLog = await harness.logLines();
    assert.equal(firstLog.filter((line) => line.startsWith("build ")).length, 1, firstLog.join("\n"));
    assert.equal(await readFile(harness.recoveryTargetFile, "utf8"), `${TARGET_IMAGE_ID}\n`);
    const fsLog = await harness.fsLogLines();
    assert.ok(
      fsLog.some((line) => line.startsWith("600 ") && line.endsWith(`/${path.basename(harness.recoveryTargetFile)}`)),
      `final mode-600 pin chmod is missing\n${fsLog.join("\n")}`,
    );

    const retry = harness.run();
    assertSucceeded(retry);
    assert.match(retry.stdout, new RegExp(`Reusing pinned immutable recovery target: ${TARGET_IMAGE_ID}`));
    const retryLog = await harness.logLines();
    assert.equal(retryLog.filter((line) => line.startsWith("build ")).length, 1, retryLog.join("\n"));
    assert.equal(await readFile(harness.recoveryTargetFile, "utf8"), `${TARGET_IMAGE_ID}\n`);
  } finally {
    await rm(harness.root, { recursive: true, force: true });
  }
});

test("recovery pin accepts only lowercase sha256 plus exactly 64 hex characters", { skip: !BASH }, async (t) => {
  const invalidPins = [
    "sha256:aa-trailing-junk",
    `sha256:${"A".repeat(64)}`,
    `${TARGET_IMAGE_ID}\nsecond-line`,
  ];
  for (const pinnedImageId of invalidPins) {
    await t.test(JSON.stringify(pinnedImageId), async () => {
      await withHarness({
        buildMemoryCoreImage: true,
        pinnedImageId,
        coreExists: false,
      }, async (result, lines) => {
        assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stderr, /Malformed pinned recovery target/);
        assert.equal(lines.some((line) => line.startsWith("build ")), false);
      });
    });
  }
});

test("newly inspected recovery image ID is validated before pinning", { skip: !BASH }, async () => {
  await withHarness({
    targetImageId: "sha256:aa-trailing-junk",
    coreExists: false,
  }, async (result, lines) => {
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Docker returned an invalid recovery target image ID/);
    assert.equal(lines.some((line) => line.includes("pipeline-recovery-status.mjs")), false);
  });
});

test("old running Core takes two stable snapshots before stop and offline restore", { skip: !BASH }, async () => {
  await withHarness({
    coreExists: true,
    coreRunning: true,
    corePaused: true,
    coreImageId: SOURCE_IMAGE_ID,
  }, async (result, lines) => {
    assertSucceeded(result);
    const ingressStop = indexOfLine(lines, "stop memory-hub proxy");
    const snapshots = lines
      .map((line, index) => [line, index])
      .filter(([line]) => line.includes("exec") && line.includes("snapshot-pipeline-recovery.mjs"))
      .map(([, index]) => index);
    assert.equal(snapshots.length, 2, lines.join("\n"));
    const coreStop = indexOfLine(lines, "stop memory-core");
    const volumeCheck = indexOfOfflineRunner(lines, "pipeline-recovery-volume-check.mjs");
    const restore = indexOfOfflineRunner(lines, "restore-pipeline-recovery.mjs");
    const recreate = indexOfLine(lines, "--force-recreate memory-core");
    assert.ok(ingressStop < snapshots[0]);
    assert.ok(snapshots[1] < coreStop);
    assert.ok(coreStop < volumeCheck);
    assert.ok(volumeCheck < restore);
    assert.ok(restore < recreate);
  });
});

test("live snapshot stabilization tolerates one bounded tail-write change", { skip: !BASH }, async () => {
  await withHarness({
    coreExists: true,
    coreRunning: true,
    corePaused: true,
    coreImageId: SOURCE_IMAGE_ID,
    snapshotMode: "changes-once",
  }, async (result, lines) => {
    assertSucceeded(result);
    assert.match(result.stdout, /stabilized on two consecutive samples/);
    const snapshots = lines.filter((line) => (
      line.includes("exec") && line.includes("snapshot-pipeline-recovery.mjs")
    ));
    assert.equal(snapshots.length, 3, lines.join("\n"));
    indexOfLine(lines, "stop memory-core");
    indexOfOfflineRunner(lines, "restore-pipeline-recovery.mjs");
  });
});

test("live snapshot stabilization exhaustion restores ingress without stopping Core", { skip: !BASH }, async () => {
  await withHarness({
    coreExists: true,
    coreRunning: true,
    corePaused: true,
    coreImageId: SOURCE_IMAGE_ID,
    snapshotMode: "always-changing",
  }, async (result, lines) => {
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /did not stabilize after 15 attempts/);
    assert.match(result.stderr, /direct MCP client and SSH tunnel/);
    assert.match(result.stderr, /restarting the quiesced ingress/);
    const snapshots = lines.filter((line) => (
      line.includes("exec") && line.includes("snapshot-pipeline-recovery.mjs")
    ));
    assert.equal(snapshots.length, 15, lines.join("\n"));
    assert.equal(lines.some((line) => line.includes("stop memory-core")), false);
    assert.equal(lines.some((line) => (
      line.includes("PIPELINE_RECOVERY_OFFLINE=1") && line.includes("restore-pipeline-recovery.mjs")
    )), false);
    const ingressStop = indexOfLine(lines, "stop memory-hub proxy");
    const ingressRestart = indexOfLine(lines, "up -d --no-deps memory-hub proxy");
    assert.ok(ingressStop < ingressRestart);
  });
});

test("stopped old Core resumes only from a matching pending manifest", { skip: !BASH }, async () => {
  await withHarness({
    coreExists: true,
    coreRunning: false,
    coreImageId: SOURCE_IMAGE_ID,
    manifestExists: true,
  }, async (result, lines) => {
    assertSucceeded(result);
    assert.match(result.stdout, /Resuming offline pipeline recovery from the existing pending manifest/);
    assert.equal(lines.some((line) => line.includes("snapshot-pipeline-recovery.mjs")), false);
    assert.equal(lines.some((line) => line.includes("stop memory-core")), false);
    indexOfOfflineRunner(lines, "restore-pipeline-recovery.mjs");
  });
});

test("missing source container resumes from a source-bound pending manifest", { skip: !BASH }, async () => {
  await withHarness({
    coreExists: false,
    manifestExists: true,
  }, async (result, lines) => {
    assertSucceeded(result);
    assert.match(result.stdout, /Resuming pending offline recovery after the source container disappeared/);
    assert.equal(lines.some((line) => line.includes("snapshot-pipeline-recovery.mjs")), false);
    indexOfOfflineRunner(lines, "restore-pipeline-recovery.mjs");
  });
});

test("applied receipt resumes with target missing, stopped, or running paused", { skip: !BASH }, async (t) => {
  const cases = [
    { name: "missing", coreExists: false },
    { name: "stopped", coreExists: true, coreRunning: false },
    { name: "running-paused", coreExists: true, coreRunning: true, corePaused: true },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      await withHarness({
        ...item,
        coreImageId: TARGET_IMAGE_ID,
        manifestExists: true,
        receiptValid: true,
      }, async (result, lines) => {
        assertSucceeded(result);
        assert.match(result.stdout, /Resuming (applied recovery after an interrupted Core replacement|a previously applied recovery deployment)/);
        assert.match(result.stdout, /Existing offline Core volume backup re-verified/);
        assert.equal(lines.some((line) => line.includes("snapshot-pipeline-recovery.mjs")), false);
        indexOfOfflineRunner(lines, "restore-pipeline-recovery.mjs");
        if (item.name === "running-paused") {
          indexOfLine(lines, "stop memory-core");
        }
      });
    });
  }
});

test("manifest or receipt target digest drift aborts before ingress quiesce", { skip: !BASH }, async (t) => {
  await t.test("manifest digest drift", async () => {
    await withHarness({
      coreExists: false,
      manifestExists: true,
      manifestTargetImageId: STALE_TARGET_IMAGE_ID,
    }, async (result, lines) => {
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /Recovery target image digest drifted after the manifest was created/);
      assert.equal(lines.some((line) => line.includes("stop memory-hub proxy")), false);
    });
  });

  await t.test("receipt digest drift", async () => {
    await withHarness({
      coreExists: false,
      manifestExists: true,
      receiptValid: true,
      receiptTargetImageId: STALE_TARGET_IMAGE_ID,
    }, async (result, lines) => {
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /Recovery target image digest drifted after the receipt was created/);
      assert.equal(lines.some((line) => line.includes("stop memory-hub proxy")), false);
    });
  });
});

test("completion marker refuses a second bridge even when the target container is missing", { skip: !BASH }, async () => {
  await withHarness({
    coreExists: false,
    manifestExists: true,
    receiptValid: true,
    deploymentComplete: true,
  }, async (result, lines) => {
    assert.equal(result.status, 1, `second bridge unexpectedly succeeded\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /Refusing a second bridge after this recovery deployment completed/);
    assert.equal(lines.some((line) => line.includes("stop memory-hub proxy")), false);
    assert.equal(lines.some((line) => (
      line.includes("PIPELINE_RECOVERY_OFFLINE=1") && line.includes("restore-pipeline-recovery.mjs")
    )), false);
  });
});
