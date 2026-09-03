#!/usr/bin/env node

/**
 * Capture every durable L0 session scope before replacing an older standalone
 * Core whose LocalStateBackend was memory-only.
 *
 * The manifest contains no credentials or message bodies. It is written to
 * the Core named volume with mode 0600 and can be merged exactly once by
 * restore-pipeline-recovery.mjs while the old Core is stopped.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.TDAI_DATA_DIR || "/data/tdai-memory";
const metadataDir = path.join(dataDir, ".metadata");
const activePath = path.join(metadataDir, "pipeline-recovery.pending.json");
const timestamp = new Date().toISOString().replaceAll(":", "-");
const archivePath = path.join(metadataDir, `pipeline-recovery.${timestamp}.json`);
const apiKey = process.env.TDAI_GATEWAY_API_KEY || "";

const pipelineStatusUrl = process.env.PIPELINE_STATUS_URL
  || "http://127.0.0.1:8420/v2/pipeline/status";
const response = await fetch(pipelineStatusUrl, {
  method: "POST",
  headers: {
    authorization: `Bearer ${apiKey}`,
    "content-type": "application/json",
    "x-tdai-service-id": process.env.TDAI_INSTANCE_ID || "default",
  },
  body: "{}",
});
if (!response.ok) throw new Error(`pipeline status failed: HTTP ${response.status}`);

const envelope = await response.json();
const status = envelope.data ?? envelope.result ?? envelope;
const runningCounts = {
  l1: Number(status?.l1?.running ?? 0),
  l2: Number(status?.l2?.running ?? 0),
  l3: Number(status?.l3?.running ?? 0),
};
const totalRunning = runningCounts.l1 + runningCounts.l2 + runningCounts.l3;
if (totalRunning !== 0) {
  throw new Error(`refusing an inconsistent snapshot while ${totalRunning} pipeline task(s) are running`);
}
const unsupportedPending = Number(status?.l2?.queued ?? 0)
  + Number(status?.l2?.held ?? 0)
  + Number(status?.l3?.queued ?? 0)
  + Number(status?.l3?.held ?? 0);
if (unsupportedPending !== 0) {
  throw new Error(`refusing to lose ${unsupportedPending} queued/held L2/L3 task(s); this bridge restores L1 only`);
}
const queuedSessionIds = Array.isArray(status?.l1?.queued_sessions)
  ? [...new Set(status.l1.queued_sessions.map(String))].sort()
  : [];
function normalizeScopes(scopes) {
  const normalized = new Map();
  for (const scope of scopes) {
    const value = {
      instanceId: String(scope?.instance_id || process.env.TDAI_INSTANCE_ID || "default"),
      sessionId: String(scope?.session_id || ""),
      teamId: String(scope?.team_id || ""),
      agentId: String(scope?.agent_id || ""),
    };
    if (!value.sessionId) continue;
    normalized.set(
      encodeScopeKey(value.instanceId, value.teamId, value.agentId, value.sessionId),
      value,
    );
  }
  return [...normalized.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, value]) => value);
}

function encodeScopeKey(...values) {
  return JSON.stringify(values.map((value) => String(value ?? "")));
}

const queuedScopes = Array.isArray(status?.l1?.queued_scopes)
  ? normalizeScopes(status.l1.queued_scopes)
  : [];
const heldSessionIds = Array.isArray(status?.l1?.held_sessions)
  ? [...new Set(status.l1.held_sessions.map(String))].sort()
  : [];
const heldScopes = Array.isArray(status?.l1?.held_scopes)
  ? normalizeScopes(status.l1.held_scopes)
  : [];
const exactQueuedScopeKeys = new Set(
  queuedScopes.map((scope) => encodeScopeKey(
    scope.instanceId,
    scope.teamId,
    scope.agentId,
    scope.sessionId,
  )),
);
const exactHeldScopeKeys = new Set(
  heldScopes.map((scope) => encodeScopeKey(
    scope.instanceId,
    scope.teamId,
    scope.agentId,
    scope.sessionId,
  )),
);
const sourceInstanceId = process.env.TDAI_INSTANCE_ID || "default";
const approvedMaxSessions = Number(process.env.PIPELINE_RECOVERY_MAX_SESSIONS || "50");
if (!Number.isSafeInteger(approvedMaxSessions) || approvedMaxSessions < 1) {
  throw new Error("PIPELINE_RECOVERY_MAX_SESSIONS must be a positive integer");
}

const db = new DatabaseSync(path.join(dataDir, "vectors.db"), { readOnly: true });
db.exec("BEGIN");
let sessions;
let l0;
let l1;
try {
  sessions = db.prepare(`
    SELECT
      session_key AS sessionKey,
      COALESCE(team_id, '') AS teamId,
      COALESCE(agent_id, '') AS agentId,
      MAX(recorded_at) AS latestRecordedAt,
      COUNT(*) AS l0Count
    FROM l0_conversations
    GROUP BY session_key, team_id, agent_id
    ORDER BY session_key, team_id, agent_id
  `).all();
  l0 = db.prepare(`
    SELECT COUNT(*) AS total, MAX(recorded_at) AS latestRecordedAt
    FROM l0_conversations
  `).get();
  l1 = db.prepare(`
    SELECT COUNT(*) AS total, MAX(created_time) AS latestCreatedAt
    FROM l1_records
  `).get();
  db.exec("COMMIT");
} catch (error) {
  try { db.exec("ROLLBACK"); } catch { /* preserve the original error */ }
  throw error;
} finally {
  db.close();
}

const sessionSnapshots = sessions.map((row) => ({
  sessionId: String(row.sessionKey),
  teamId: String(row.teamId || ""),
  agentId: String(row.agentId || ""),
  latestRecordedAt: row.latestRecordedAt ?? null,
  l0Count: Number(row.l0Count ?? 0),
  // Old LocalStateBackend timers, buffers, and held work are process-local and
  // cannot be inspected reliably. Every durable L0 scope therefore receives
  // one bounded recovery probe. Already-extracted scopes are cheap no-ops;
  // scopes hidden behind an unexpired timer are no longer stranded.
  needsRecovery: true,
  wasQueued: queuedScopes.length > 0
    ? exactQueuedScopeKeys.has(encodeScopeKey(
        sourceInstanceId,
        String(row.teamId || ""),
        String(row.agentId || ""),
        String(row.sessionKey),
      ))
    : queuedSessionIds.includes(String(row.sessionKey)),
  wasHeld: heldScopes.length > 0
    ? exactHeldScopeKeys.has(encodeScopeKey(
        sourceInstanceId,
        String(row.teamId || ""),
        String(row.agentId || ""),
        String(row.sessionKey),
      ))
    : heldSessionIds.includes(String(row.sessionKey)),
}));
if (queuedScopes.length === 0) {
  const legacyScopeCounts = new Map();
  for (const session of sessionSnapshots.filter((entry) => entry.wasQueued)) {
    legacyScopeCounts.set(session.sessionId, (legacyScopeCounts.get(session.sessionId) || 0) + 1);
  }
  const ambiguous = [...legacyScopeCounts.values()].filter((count) => count > 1).length;
  if (ambiguous > 0) {
    throw new Error(`legacy pipeline status maps ${ambiguous} queued session id(s) to multiple tenancy scopes`);
  }
}

const manifest = {
  schemaVersion: 1,
  state: "pending",
  createdAt: new Date().toISOString(),
  source: {
    containerHostname: process.env.HOSTNAME || "unknown",
    dataDir,
    instanceId: sourceInstanceId,
    imageId: process.env.PIPELINE_RECOVERY_SOURCE_IMAGE_ID || "unknown",
  },
  targetImageId: process.env.PIPELINE_RECOVERY_TARGET_IMAGE_ID || "unknown",
  approvedMaxSessions,
  queueSnapshot: {
    queuedL1Count: Number(status?.l1?.queued ?? 0),
    runningL1Count: runningCounts.l1,
    queuedSessionIds,
    queuedScopes,
    heldL1Count: Number(status?.l1?.held ?? 0),
    heldSessionIds,
    heldScopes,
    scopePrecision: queuedScopes.length > 0 ? "exact" : "legacy-session-id",
  },
  recoverySelectionPolicy: "all-durable-l0-scopes",
  durableDataSnapshot: {
    l0Total: Number(l0?.total ?? 0),
    l0LatestRecordedAt: l0?.latestRecordedAt ?? null,
    l1Total: Number(l1?.total ?? 0),
    l1LatestCreatedAt: l1?.latestCreatedAt ?? null,
  },
  sessions: sessionSnapshots,
};
// This fingerprint gates stopping the old Core. It intentionally includes the
// complete durable L0/L1 watermarks as well as the canonical queue and scope
// evidence. Every ingress path, including a direct MCP SSH tunnel, must be
// quiesced before two samples can match and the old process may be stopped.
const consistencyFingerprint = crypto.createHash("sha256").update(JSON.stringify({
  queueSnapshot: manifest.queueSnapshot,
  durableDataSnapshot: manifest.durableDataSnapshot,
  sessions: manifest.sessions,
})).digest("hex");
manifest.consistencyFingerprint = consistencyFingerprint;

fs.mkdirSync(metadataDir, { recursive: true, mode: 0o700 });
const encoded = `${JSON.stringify(manifest, null, 2)}\n`;
const tmpPath = `${activePath}.tmp-${process.pid}`;
let supersededPath;
if (fs.existsSync(activePath)) {
  supersededPath = path.join(metadataDir, `pipeline-recovery.superseded.${timestamp}.json`);
  fs.copyFileSync(activePath, supersededPath);
  fs.chmodSync(supersededPath, 0o600);
}
fs.writeFileSync(tmpPath, encoded, { encoding: "utf8", mode: 0o600 });
fs.renameSync(tmpPath, activePath);
fs.copyFileSync(activePath, archivePath);
fs.chmodSync(activePath, 0o600);
fs.chmodSync(archivePath, 0o600);

console.log(JSON.stringify({
  activePath,
  archivePath,
  supersededPath,
  sha256: crypto.createHash("sha256").update(encoded).digest("hex"),
  consistencyFingerprint,
  queuedL1Count: manifest.queueSnapshot.queuedL1Count,
  queuedSessionCount: queuedSessionIds.length,
  selectedSessionCount: manifest.sessions.filter((session) => session.needsRecovery).length,
  savedSessionCount: manifest.sessions.length,
  l0Total: manifest.durableDataSnapshot.l0Total,
  l1Total: manifest.durableDataSnapshot.l1Total,
}));
