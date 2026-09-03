#!/usr/bin/env node

/** Release a reviewed number of durable recovery successors through Core API. */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

let maxSessions = 1;
let releaseId;
let targetInstanceId;
let targetTeamId;
let targetAgentId;
let targetSessionId;
for (let index = 2; index < process.argv.length; index++) {
  const arg = process.argv[index];
  if (arg === "--max-sessions" && process.argv[index + 1]) {
    maxSessions = Number(process.argv[++index]);
  } else if (arg === "--release-id" && process.argv[index + 1]) {
    releaseId = process.argv[++index].trim();
  } else if (arg === "--instance-id" && process.argv[index + 1]) {
    targetInstanceId = process.argv[++index].trim();
  } else if (arg === "--team-id" && process.argv[index + 1]) {
    targetTeamId = process.argv[++index].trim();
  } else if (arg === "--agent-id" && process.argv[index + 1]) {
    targetAgentId = process.argv[++index].trim();
  } else if (arg === "--session-id" && process.argv[index + 1]) {
    targetSessionId = process.argv[++index].trim();
  } else if (arg === "--help") {
    console.log(
      "Usage: release-pipeline-recovery.mjs --release-id ID [--max-sessions N] "
      + "[--instance-id ID --team-id ID --agent-id ID --session-id ID]",
    );
    process.exit(0);
  } else {
    throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
}
if (!Number.isSafeInteger(maxSessions) || maxSessions < 1 || maxSessions > 100) {
  throw new Error("--max-sessions must be an integer between 1 and 100");
}
const releaseIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
if (typeof releaseId !== "string" || !releaseIdPattern.test(releaseId)) {
  throw new Error(
    "--release-id is required and must be a safe non-empty string of at most 128 characters",
  );
}

function isExactTargetScope(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return [value.instance_id, value.team_id, value.agent_id, value.session_id].every((id) => (
    typeof id === "string"
    && id.length > 0
    && id.length <= 256
    && id === id.trim()
    && !id.includes("\0")
  ));
}

function targetScopesEqual(left, right) {
  if (left === undefined || right === undefined) return left === right;
  if (!isExactTargetScope(left) || !isExactTargetScope(right)) return false;
  return left.instance_id === right.instance_id
    && left.team_id === right.team_id
    && left.agent_id === right.agent_id
    && left.session_id === right.session_id;
}

const anyTargetArgument = [targetInstanceId, targetTeamId, targetAgentId, targetSessionId]
  .some((value) => value !== undefined);
let targetScope;
if (anyTargetArgument) {
  targetScope = {
    instance_id: targetInstanceId || process.env.TDAI_INSTANCE_ID || "default",
    team_id: targetTeamId || "",
    agent_id: targetAgentId || "",
    session_id: targetSessionId || "",
  };
  if (!isExactTargetScope(targetScope)) {
    throw new Error(
      "exact release requires non-empty --team-id, --agent-id, and --session-id; "
      + "--instance-id may use TDAI_INSTANCE_ID/default",
    );
  }
  if (maxSessions !== 1) {
    throw new Error("exact release requires --max-sessions 1");
  }
}

const dataDir = process.env.TDAI_DATA_DIR || "/data/tdai-memory";
const metadataDir = path.join(dataDir, ".metadata");
const pendingPath = path.join(metadataDir, "pipeline-recovery.release.pending.json");

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function createJsonExclusive0600(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  let fd;
  try {
    fd = openSync(filePath, "wx", 0o600);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8" });
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
  return true;
}

function validatePending(value) {
  if (value?.schemaVersion !== 1
    || typeof value.release_id !== "string"
    || !releaseIdPattern.test(value.release_id)
    || !Number.isSafeInteger(value.max_sessions)
    || value.max_sessions < 1
    || value.max_sessions > 100
    || (value.target_scope !== undefined && !isExactTargetScope(value.target_scope))
    || typeof value.createdAt !== "string"
    || value.createdAt.length === 0) {
    throw new Error(`malformed recovery release pending file: ${pendingPath}`);
  }
  return value;
}

function receiptMatches(receipt, pending) {
  return receipt?.schemaVersion === 1
    && receipt.release_id === pending.release_id
    && receipt.requested_max_sessions === pending.max_sessions
    && receipt.approved_max_sessions === pending.max_sessions
    && targetScopesEqual(receipt.target_scope, pending.target_scope)
    && Number.isSafeInteger(receipt.released)
    && receipt.released >= 0
    && receipt.released <= pending.max_sessions;
}

async function readReceiptAfterExclusiveRace(filePath, pending) {
  let lastError;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const receipt = readJson(filePath);
      if (!receiptMatches(receipt, pending)) {
        throw new Error(`release receipt does not match pending operation: ${filePath}`);
      }
      return receipt;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw lastError;
}

async function readPendingAfterExclusiveRace() {
  let lastError;
  // O_EXCL exposes the winning inode before its short JSON write completes.
  // Give that writer a bounded interval, while keeping a crashed partial file
  // fail-closed for operator inspection.
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      return validatePending(readJson(pendingPath));
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw lastError;
}

function operationsMatch(left, right) {
  return left.release_id === right.release_id
    && left.max_sessions === right.max_sessions
    && targetScopesEqual(left.target_scope, right.target_scope);
}

function removeMatchingPending(operation) {
  if (!existsSync(pendingPath)) return;
  let current;
  try {
    current = validatePending(readJson(pendingPath));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return;
    throw error;
  }
  if (!operationsMatch(current, operation)) {
    throw new Error("refusing to remove a different recovery release pending operation");
  }
  try {
    unlinkSync(pendingPath);
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "ENOENT") throw error;
  }
}

const receiptPath = path.join(
  metadataDir,
  `pipeline-recovery.release.receipt.${releaseId}.json`,
);
const requestedOperation = {
  release_id: releaseId,
  max_sessions: maxSessions,
  ...(targetScope ? { target_scope: targetScope } : {}),
};

async function reuseCompletedReceiptIfPresent() {
  if (!existsSync(receiptPath)) return false;
  const receipt = await readReceiptAfterExclusiveRace(receiptPath, requestedOperation);
  chmodSync(receiptPath, 0o600);
  if (existsSync(pendingPath)) {
    let currentPending;
    try {
      currentPending = await readPendingAfterExclusiveRace();
    } catch (error) {
      if (existsSync(pendingPath)) throw error;
    }
    if (currentPending?.release_id === releaseId) {
      if (currentPending.max_sessions !== maxSessions) {
        throw new Error(
          `release receipt ${releaseId} uses --max-sessions ${maxSessions}, `
          + `but its pending file uses ${currentPending.max_sessions}`,
        );
      }
      removeMatchingPending(requestedOperation);
    }
  }
  console.log(JSON.stringify({
    releaseId,
    released: receipt.released,
    approvedMaxSessions: receipt.approved_max_sessions,
    ...(receipt.target_scope ? { targetScope: receipt.target_scope } : {}),
    receiptPath,
    receiptReused: true,
  }));
  return true;
}

// Check both before and after acquiring pending. The second check closes the
// window where another process writes its receipt and removes pending between
// this process's first receipt check and O_EXCL create.
if (await reuseCompletedReceiptIfPresent()) {
  process.exit(0);
}

const pendingCandidate = {
  schemaVersion: 1,
  createdAt: new Date().toISOString(),
  release_id: releaseId,
  max_sessions: maxSessions,
  ...(targetScope ? { target_scope: targetScope } : {}),
};
const createdPending = createJsonExclusive0600(pendingPath, pendingCandidate);
const pending = createdPending ? pendingCandidate : await readPendingAfterExclusiveRace();
if (!createdPending) chmodSync(pendingPath, 0o600);
if (pending.release_id !== releaseId) {
  throw new Error(
    `another release (${pending.release_id}) is pending; finish it before starting ${releaseId}`,
  );
}
if (pending.max_sessions !== maxSessions) {
  throw new Error(
    `pending release ${pending.release_id} requires --max-sessions ${pending.max_sessions}; `
    + "retry with the original parameters",
  );
}
if (!targetScopesEqual(pending.target_scope, targetScope)) {
  throw new Error(
    `pending release ${pending.release_id} requires its original exact target scope; `
    + "retry with the original scope parameters",
  );
}
if (await reuseCompletedReceiptIfPresent()) {
  process.exit(0);
}

const port = process.env.TDAI_GATEWAY_PORT || "8420";
const timeoutMs = Number(process.env.PIPELINE_RECOVERY_RELEASE_TIMEOUT_MS || "30000");
if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
  throw new Error("PIPELINE_RECOVERY_RELEASE_TIMEOUT_MS must be an integer between 1 and 300000");
}
const response = await fetch(`http://127.0.0.1:${port}/v2/pipeline/recovery/release`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${process.env.TDAI_GATEWAY_API_KEY || ""}`,
    "content-type": "application/json",
    "x-tdai-service-id": pending.target_scope?.instance_id
      || process.env.TDAI_INSTANCE_ID
      || "default",
  },
  body: JSON.stringify({
    release_id: pending.release_id,
    max_sessions: pending.max_sessions,
    ...(pending.target_scope ? { target_scope: pending.target_scope } : {}),
  }),
  signal: AbortSignal.timeout(timeoutMs),
});
let body;
try {
  body = await response.json();
} catch {
  body = undefined;
}
if (!response.ok || body?.code !== 0) {
  throw new Error(`recovery release failed: HTTP ${response.status}, code=${body?.code ?? "unknown"}`);
}
if (body?.data?.release_id !== pending.release_id
  || !Number.isSafeInteger(body?.data?.released)
  || body.data.released < 0
  || body.data.released > pending.max_sessions
  || body?.data?.approved_max_sessions !== pending.max_sessions
  || !targetScopesEqual(body?.data?.target_scope, pending.target_scope)) {
  throw new Error("recovery release returned a malformed or mismatched success response");
}

const receipt = {
  schemaVersion: 1,
  completedAt: new Date().toISOString(),
  release_id: pending.release_id,
  requested_max_sessions: pending.max_sessions,
  released: body.data.released,
  approved_max_sessions: body.data.approved_max_sessions,
  ...(pending.target_scope ? { target_scope: pending.target_scope } : {}),
  request_id: typeof body.request_id === "string" ? body.request_id : "unknown",
};
// The receipt is durable before the pending marker is removed. A crash between
// these two operations is finalized by the receipt-reuse path above.
const createdReceipt = createJsonExclusive0600(receiptPath, receipt);
if (!createdReceipt) {
  const existingReceipt = await readReceiptAfterExclusiveRace(receiptPath, pending);
  if (existingReceipt.released !== receipt.released
    || existingReceipt.approved_max_sessions !== receipt.approved_max_sessions) {
    throw new Error(`release receipt conflicts with API result: ${receiptPath}`);
  }
}
removeMatchingPending(pending);

console.log(JSON.stringify({
  releaseId: pending.release_id,
  released: receipt.released,
  approvedMaxSessions: receipt.approved_max_sessions,
  ...(receipt.target_scope ? { targetScope: receipt.target_scope } : {}),
  receiptPath,
  receiptReused: !createdReceipt,
}));
