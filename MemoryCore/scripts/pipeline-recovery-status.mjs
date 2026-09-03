#!/usr/bin/env node

/** Inspect or complete the idempotent offline pipeline-recovery deployment. */

import crypto from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const args = new Set(process.argv.slice(2));
const knownArgs = new Set(["--mark-deployment-complete", "--help"]);
for (const arg of args) {
  if (!knownArgs.has(arg)) {
    console.error(`Unknown argument: ${arg}`);
    process.exit(2);
  }
}
if (args.has("--help")) {
  console.log("Usage: pipeline-recovery-status.mjs [--mark-deployment-complete]");
  process.exit(0);
}

const dataDir = process.env.TDAI_DATA_DIR || "/data/tdai-memory";
const metadataDir = path.join(dataDir, ".metadata");
const manifestPath = path.join(metadataDir, "pipeline-recovery.pending.json");
const statePath = path.join(metadataDir, "pipeline-state.json");
const latestReceiptPath = path.join(metadataDir, "pipeline-recovery.last-receipt.json");
const markingComplete = args.has("--mark-deployment-complete");

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

let manifestFingerprint;
let manifest;
if (existsSync(manifestPath)) {
  const bytes = readFileSync(manifestPath);
  manifestFingerprint = crypto.createHash("sha256").update(bytes).digest("hex");
  manifest = JSON.parse(bytes.toString("utf8"));
  if (manifest?.schemaVersion !== 1) {
    throw new Error(`unsupported recovery manifest: ${manifestPath}`);
  }
}

let state;
if (existsSync(statePath)) {
  state = readJson(statePath);
  if (state?.schemaVersion !== 1 || !Array.isArray(state.appliedRecoveryManifests)) {
    throw new Error(`unsupported pipeline state: ${statePath}`);
  }
}

let receipt;
if (existsSync(latestReceiptPath)) {
  receipt = readJson(latestReceiptPath);
  if (receipt?.schemaVersion !== 1) {
    throw new Error(`unsupported recovery receipt: ${latestReceiptPath}`);
  }
}

const receiptMatchesManifest = Boolean(
  manifestFingerprint
  && receipt?.manifestFingerprint === manifestFingerprint,
);
const receiptLedgerApplied = Boolean(
  receipt?.recoveryApplicationKey
  && state?.appliedRecoveryManifests?.includes(receipt.recoveryApplicationKey),
);
const immutableReceiptPath = receiptMatchesManifest
  ? path.join(
      metadataDir,
      `pipeline-recovery.receipt.${manifestFingerprint}.${receipt.restoreMode}.json`,
    )
  : undefined;
const immutableReceiptMatches = Boolean(
  immutableReceiptPath
  && existsSync(immutableReceiptPath)
  && readJson(immutableReceiptPath)?.recoveryApplicationKey === receipt?.recoveryApplicationKey,
);
const receiptValid = receiptMatchesManifest && receiptLedgerApplied && immutableReceiptMatches;
const markerPath = manifestFingerprint
  ? path.join(metadataDir, `pipeline-recovery.deployment-complete.${manifestFingerprint}.json`)
  : undefined;

if (markingComplete) {
  if (!receiptValid || !markerPath) {
    throw new Error("refusing to complete a deployment without a valid manifest, ledger, and receipt");
  }
  mkdirSync(metadataDir, { recursive: true, mode: 0o700 });
  if (!existsSync(markerPath)) {
    const marker = {
      schemaVersion: 1,
      completedAt: new Date().toISOString(),
      manifestFingerprint,
      recoveryApplicationKey: receipt.recoveryApplicationKey,
      targetImageId: receipt.targetImageId,
      pipelineStateSha256: receipt.pipelineStateSha256,
    };
    const tmpPath = `${markerPath}.tmp-${process.pid}`;
    writeFileSync(tmpPath, `${JSON.stringify(marker, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, markerPath);
    chmodSync(markerPath, 0o600);
  }
}

let deploymentComplete = false;
if (markerPath && existsSync(markerPath)) {
  const marker = readJson(markerPath);
  deploymentComplete = Boolean(
    receiptValid
    && marker?.manifestFingerprint === manifestFingerprint
    && marker?.recoveryApplicationKey === receipt?.recoveryApplicationKey,
  );
}

console.log(JSON.stringify({
  manifestExists: Boolean(manifest),
  manifestFingerprint,
  stateExists: Boolean(state),
  receiptExists: Boolean(receipt),
  receiptValid,
  deploymentComplete,
  recoveryApplicationKey: receipt?.recoveryApplicationKey,
  manifestSourceImageId: manifest?.source?.imageId,
  manifestTargetImageId: manifest?.targetImageId,
  manifestApprovedMaxSessions: manifest?.approvedMaxSessions,
  sourceImageId: receipt?.sourceImageId,
  targetImageId: receipt?.targetImageId,
  backupPath: receipt?.backupPath,
  markerPath: deploymentComplete ? markerPath : undefined,
}));
