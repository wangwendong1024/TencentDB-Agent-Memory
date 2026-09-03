#!/usr/bin/env node

/**
 * Restore a pre-recreate pipeline recovery manifest into LocalStateBackend's
 * durable queue. This never rewrites L0/L1 data and is idempotent by task id.
 *
 * Default: restore every scope selected by the snapshot. New manifests select
 * all durable L0 scopes because the legacy backend's timers and buffers cannot
 * be inspected safely. Legacy manifests still restore their queued scopes.
 * Use --all-sessions only after an operator has reviewed the backlog budget.
 */

import crypto from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = new Set(process.argv.slice(2));
const knownArgs = new Set(["--all-sessions", "--dry-run", "--help"]);
for (const arg of args) {
  if (!knownArgs.has(arg)) {
    console.error(`Unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (args.has("--help")) {
  console.log("Usage: restore-pipeline-recovery.mjs [--all-sessions] [--dry-run]");
  process.exit(0);
}
if (!args.has("--dry-run") && process.env.PIPELINE_RECOVERY_OFFLINE !== "1") {
  throw new Error(
    "refusing live state replacement: stop Memory Core and set PIPELINE_RECOVERY_OFFLINE=1",
  );
}

const dataDir = process.env.TDAI_DATA_DIR || "/data/tdai-memory";
const metadataDir = path.join(dataDir, ".metadata");
const manifestPath = process.env.PIPELINE_RECOVERY_MANIFEST
  || path.join(metadataDir, "pipeline-recovery.pending.json");
const statePath = process.env.PIPELINE_STATE_PATH
  || path.join(metadataDir, "pipeline-state.json");

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function encodeScopeKey(...values) {
  return JSON.stringify(values.map((value) => String(value ?? "")));
}

if (!existsSync(manifestPath)) {
  throw new Error(`Recovery manifest not found: ${manifestPath}`);
}
const manifestBytes = readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes.toString("utf8"));
if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.sessions)) {
  throw new Error(`Unsupported or malformed recovery manifest: ${manifestPath}`);
}
const manifestFingerprint = crypto.createHash("sha256").update(manifestBytes).digest("hex");
const restoreMode = args.has("--all-sessions") ? "all-sessions" : "queued-sessions";
const recoveryApplicationKey = `${manifestFingerprint}:${restoreMode}`;

let state = {
  schemaVersion: 1,
  savedAt: new Date().toISOString(),
  sessionStates: [],
  buffers: [],
  timers: [],
  queuedTasks: [],
  inFlightTasks: [],
  heldTasks: [],
  appliedRecoveryManifests: [],
  notifiedConversationIds: [],
  releaseOperations: [],
};
if (existsSync(statePath)) {
  state = readJson(statePath);
  if (state?.schemaVersion !== 1
    || !Array.isArray(state.sessionStates)
    || !Array.isArray(state.buffers)
    || !Array.isArray(state.timers)
    || !Array.isArray(state.queuedTasks)
    || !Array.isArray(state.inFlightTasks)
    || (state.heldTasks !== undefined && !Array.isArray(state.heldTasks))
    || (state.appliedRecoveryManifests !== undefined && !Array.isArray(state.appliedRecoveryManifests))
    || (state.notifiedConversationIds !== undefined && !Array.isArray(state.notifiedConversationIds))
    || (state.releaseOperations !== undefined && !Array.isArray(state.releaseOperations))) {
    throw new Error(`Unsupported or malformed pipeline state: ${statePath}`);
  }
}
state.heldTasks ??= [];
state.appliedRecoveryManifests ??= [];
state.notifiedConversationIds ??= [];
state.releaseOperations ??= [];

const instanceId = String(manifest?.source?.instanceId || "default");
const recoverySessions = manifest.sessions.map((session) => ({ ...session }));

// Close the tiny interval between the final live status snapshot and Core
// shutdown. Any L0 scope that appeared or grew in that interval gets one
// conservative recovery batch, so direct Core clients cannot strand it.
const vectorsPath = path.join(dataDir, "vectors.db");
if (existsSync(vectorsPath)) {
  const db = new DatabaseSync(vectorsPath, { readOnly: true });
  let liveScopes;
  db.exec("BEGIN");
  try {
    liveScopes = db.prepare(`
      SELECT session_key AS sessionId,
             COALESCE(team_id, '') AS teamId,
             COALESCE(agent_id, '') AS agentId,
             COUNT(*) AS l0Count,
             MAX(recorded_at) AS latestRecordedAt
      FROM l0_conversations
      GROUP BY session_key, team_id, agent_id
    `).all();
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
    throw error;
  } finally {
    db.close();
  }
  const byScope = new Map(recoverySessions.map((session) => [encodeScopeKey(
    String(session?.teamId || ""),
    String(session?.agentId || ""),
    String(session?.sessionId || ""),
  ), session]));
  for (const live of liveScopes) {
    const scopeKey = encodeScopeKey(live.teamId, live.agentId, live.sessionId);
    const snapshotted = byScope.get(scopeKey);
    if (!snapshotted) {
      const addedScope = {
        ...live,
        needsRecovery: true,
        wasQueued: true,
        observedAfterFreeze: true,
      };
      recoverySessions.push(addedScope);
      byScope.set(scopeKey, addedScope);
    } else if (Number(live.l0Count) > Number(snapshotted.l0Count || 0)) {
      snapshotted.needsRecovery = true;
      snapshotted.wasQueued = true;
      snapshotted.observedAfterFreeze = true;
      snapshotted.l0Count = Number(live.l0Count);
      snapshotted.latestRecordedAt = live.latestRecordedAt;
    }
  }
}

const selectedRaw = recoverySessions.filter((session) =>
  args.has("--all-sessions")
    || session?.needsRecovery === true
    || (session?.needsRecovery === undefined && session?.wasQueued === true),
);
const configuredMaxSessions = Number(process.env.PIPELINE_RECOVERY_MAX_SESSIONS || "50");
const manifestMaxSessions = Number(manifest?.approvedMaxSessions);
const maxSessions = Number.isSafeInteger(manifestMaxSessions) && manifestMaxSessions > 0
  ? manifestMaxSessions
  : configuredMaxSessions;
if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) {
  throw new Error("PIPELINE_RECOVERY_MAX_SESSIONS must be a positive integer");
}
const selected = [];
const selectedScopeKeys = new Set();
for (const session of selectedRaw) {
  const sessionId = String(session?.sessionId ?? "");
  if (!sessionId) throw new Error("recovery manifest contains an empty sessionId");
  const normalized = {
    ...session,
    sessionId,
    teamId: String(session?.teamId ?? ""),
    agentId: String(session?.agentId ?? ""),
  };
  const scopeKey = encodeScopeKey(instanceId, normalized.teamId, normalized.agentId, sessionId);
  if (selectedScopeKeys.has(scopeKey)) continue;
  selectedScopeKeys.add(scopeKey);
  selected.push(normalized);
}
selected.sort((a, b) => {
  const aKnownPending = a.wasQueued === true || a.wasHeld === true ? 1 : 0;
  const bKnownPending = b.wasQueued === true || b.wasHeld === true ? 1 : 0;
  return bKnownPending - aKnownPending
    || a.sessionId.localeCompare(b.sessionId)
    || a.teamId.localeCompare(b.teamId)
    || a.agentId.localeCompare(b.agentId);
});
const manifestAlreadyApplied = state.appliedRecoveryManifests.includes(recoveryApplicationKey);
if (!manifestAlreadyApplied && selected.length > maxSessions) {
  throw new Error(`recovery selects ${selected.length} sessions, exceeding approved maximum ${maxSessions}`);
}
if (Number(manifest?.queueSnapshot?.queuedL1Count ?? 0) > 0 && selected.length === 0) {
  throw new Error("manifest reports queued L1 work but no valid recovery sessions were selected");
}
const existingIds = new Set(
  [...state.queuedTasks, ...state.inFlightTasks, ...state.heldTasks]
    .map((task) => task?.id)
    .filter((id) => typeof id === "string"),
);
const l1ScopeKey = (value) => encodeScopeKey(
  String(value?.instanceId || value?.data?.instanceId || "default"),
  String(value?.teamId || value?.data?.teamId || ""),
  String(value?.agentId || value?.data?.agentId || ""),
  String(value?.sessionId || ""),
);
const existingL1Scopes = new Set(
  [...state.queuedTasks, ...state.inFlightTasks, ...state.heldTasks]
    .filter((task) => task?.type === "L1")
    .map(l1ScopeKey),
);
let added = 0;
for (const session of selected) {
  if (manifestAlreadyApplied) break;
  const sessionId = String(session?.sessionId ?? "");
  if (!sessionId) continue;
  const teamId = String(session?.teamId ?? "");
  const agentId = String(session?.agentId ?? "");
  const scopeKey = encodeScopeKey(instanceId, teamId, agentId, sessionId);
  if (existingL1Scopes.has(scopeKey)) continue;
  const digest = crypto.createHash("sha256")
    .update(scopeKey)
    .digest("hex")
    .slice(0, 24);
  const taskId = `L1-recovery-${digest}`;
  if (existingIds.has(taskId)) continue;

  // Recovery work is restored durably but held until an operator releases a
  // reviewed number of scopes. Recreating or unpausing Core therefore cannot
  // turn a conservative legacy-state recovery into an LLM request storm.
  state.heldTasks.push({
    id: taskId,
    type: "L1",
    instanceId,
    sessionId,
    ...(teamId ? { teamId } : {}),
    ...(agentId ? { agentId } : {}),
    priority: session.wasQueued === true || session.wasHeld === true ? -1 : 0,
    data: {
      instanceId,
      ...(teamId ? { teamId } : {}),
      ...(agentId ? { agentId } : {}),
      recovery: true,
      recoveryAwaitingApproval: true,
      heldBacklog: true,
      recoveryBatchLimit: 1,
      recoveryManifestCreatedAt: String(manifest.createdAt || ""),
    },
    createdAt: Date.parse(manifest.createdAt) || Date.now(),
  });
  existingIds.add(taskId);
  existingL1Scopes.add(scopeKey);
  added++;
}
if (!args.has("--dry-run") && !manifestAlreadyApplied) {
  state.appliedRecoveryManifests.push(recoveryApplicationKey);
  state.appliedRecoveryManifests.sort();
}
state.queuedTasks.sort((a, b) => (a.priority - b.priority) || (a.createdAt - b.createdAt));
state.heldTasks.sort((a, b) => (a.priority - b.priority) || (a.createdAt - b.createdAt));
if (!manifestAlreadyApplied) state.savedAt = new Date().toISOString();

const encoded = !args.has("--dry-run") && manifestAlreadyApplied && existsSync(statePath)
  ? readFileSync(statePath, "utf8")
  : `${JSON.stringify(state, null, 2)}\n`;
const sha256 = crypto.createHash("sha256").update(encoded).digest("hex");
const receiptName = `pipeline-recovery.receipt.${manifestFingerprint}.${restoreMode}.json`;
const receiptPathCandidate = path.join(metadataDir, receiptName);
const pendingReceiptPath = `${receiptPathCandidate}.pending`;
const receipt = {
  schemaVersion: 1,
  completedAt: new Date().toISOString(),
  manifestFingerprint,
  recoveryApplicationKey,
  restoreMode,
  selectedSessions: selected.length,
  addedTasks: added,
  totalQueuedTasks: state.queuedTasks.length,
  totalHeldTasks: state.heldTasks.length,
  pipelineStateSha256: sha256,
  sourceImageId: process.env.PIPELINE_RECOVERY_SOURCE_IMAGE_ID || "unknown",
  targetImageId: process.env.PIPELINE_RECOVERY_TARGET_IMAGE_ID || "unknown",
  backupPath: process.env.PIPELINE_RECOVERY_BACKUP_PATH || "unknown",
};
const receiptEncoded = `${JSON.stringify(receipt, null, 2)}\n`;
if (!args.has("--dry-run") && !manifestAlreadyApplied) {
  mkdirSync(metadataDir, { recursive: true, mode: 0o700 });
  // Prepare an immutable receipt before committing state. If the process dies
  // after the state rename, the next invocation can finalize this exact draft
  // instead of inventing different counts or a different backup association.
  const pendingTmpPath = `${pendingReceiptPath}.tmp-${process.pid}`;
  writeFileSync(pendingTmpPath, receiptEncoded, { encoding: "utf8", mode: 0o600 });
  chmodSync(pendingTmpPath, 0o600);
  renameSync(pendingTmpPath, pendingReceiptPath);
  chmodSync(pendingReceiptPath, 0o600);
  if (existsSync(statePath)) {
    const backupPath = `${statePath}.before-recovery-${Date.now()}`;
    copyFileSync(statePath, backupPath);
    chmodSync(backupPath, 0o600);
  }
  const tmpPath = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, encoded, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, statePath);
  chmodSync(statePath, 0o600);
}

let receiptPath;
let receiptReused = false;
if (!args.has("--dry-run")) {
  receiptPath = receiptPathCandidate;
  if (manifestAlreadyApplied) {
    if (!existsSync(receiptPath)) {
      if (!existsSync(pendingReceiptPath)) {
        throw new Error(`recovery ledger exists but immutable receipt is missing: ${receiptPath}`);
      }
      const pendingReceipt = readJson(pendingReceiptPath);
      if (pendingReceipt?.recoveryApplicationKey !== recoveryApplicationKey) {
        throw new Error(`pending recovery receipt does not match its ledger key: ${pendingReceiptPath}`);
      }
      renameSync(pendingReceiptPath, receiptPath);
      chmodSync(receiptPath, 0o600);
    }
    const existingReceipt = readJson(receiptPath);
    if (existingReceipt?.recoveryApplicationKey !== recoveryApplicationKey) {
      throw new Error(`recovery receipt does not match its ledger key: ${receiptPath}`);
    }
    receiptReused = true;
  } else {
    renameSync(pendingReceiptPath, receiptPath);
    chmodSync(receiptPath, 0o600);
  }
  const latestReceiptPath = path.join(metadataDir, "pipeline-recovery.last-receipt.json");
  const immutableReceiptEncoded = readFileSync(receiptPath, "utf8");
  const latestTmpPath = `${latestReceiptPath}.tmp-${process.pid}`;
  writeFileSync(latestTmpPath, immutableReceiptEncoded, { encoding: "utf8", mode: 0o600 });
  chmodSync(latestTmpPath, 0o600);
  renameSync(latestTmpPath, latestReceiptPath);
  chmodSync(latestReceiptPath, 0o600);
}

console.log(JSON.stringify({
  mode: restoreMode,
  dryRun: args.has("--dry-run"),
  selectedSessions: selected.length,
  approvedMaxSessions: maxSessions,
  addedTasks: added,
  totalQueuedTasks: state.queuedTasks.length,
  totalHeldTasks: state.heldTasks.length,
  manifestAlreadyApplied,
  manifestFingerprint,
  recoveryApplicationKey,
  sha256,
  receiptPath,
  receiptReused,
}));
