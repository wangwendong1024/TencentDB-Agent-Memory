import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./pipeline-recovery-status.mjs", import.meta.url));

function run(dataDir, ...args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, TDAI_DATA_DIR: dataDir },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("status validates the immutable receipt and marks completion idempotently", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-status-"));
  const metadataDir = join(dir, ".metadata");
  mkdirSync(metadataDir, { recursive: true });
  const manifest = `${JSON.stringify({ schemaVersion: 1, sessions: [] })}\n`;
  const fingerprint = createHash("sha256").update(manifest).digest("hex");
  const applicationKey = `${fingerprint}:queued-sessions`;
  const receipt = {
    schemaVersion: 1,
    manifestFingerprint: fingerprint,
    recoveryApplicationKey: applicationKey,
    restoreMode: "queued-sessions",
    sourceImageId: "sha256:old",
    targetImageId: "sha256:new",
    backupPath: "/safe/core-volume.tgz",
    pipelineStateSha256: "state-hash",
  };
  writeFileSync(join(metadataDir, "pipeline-recovery.pending.json"), manifest);
  writeFileSync(join(metadataDir, "pipeline-state.json"), JSON.stringify({
    schemaVersion: 1,
    appliedRecoveryManifests: [applicationKey],
  }));
  writeFileSync(
    join(metadataDir, `pipeline-recovery.receipt.${fingerprint}.queued-sessions.json`),
    JSON.stringify(receipt),
  );
  writeFileSync(
    join(metadataDir, "pipeline-recovery.last-receipt.json"),
    JSON.stringify(receipt),
  );

  try {
    const before = run(dir);
    assert.equal(before.receiptValid, true);
    assert.equal(before.deploymentComplete, false);
    const first = run(dir, "--mark-deployment-complete");
    assert.equal(first.deploymentComplete, true);
    const marker = readFileSync(first.markerPath, "utf8");
    const second = run(dir, "--mark-deployment-complete");
    assert.equal(second.deploymentComplete, true);
    assert.equal(readFileSync(first.markerPath, "utf8"), marker);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
