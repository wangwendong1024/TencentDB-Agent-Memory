import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("../deploy-macos.sh", import.meta.url));
const source = readFileSync(scriptPath, "utf8").replaceAll("\r\n", "\n");

test("recovery recreate is explicitly paused and offline", () => {
  assert.match(source, /--restore-pipeline-recovery requires --pipeline-paused/);
  assert.match(source, /--network none/);
  assert.match(source, /PIPELINE_RECOVERY_OFFLINE=1/);
  assert.match(source, /--force-recreate memory-core/);
  assert.match(source, /Refusing a second bridge after this recovery deployment completed/);
  assert.match(source, /Resuming applied recovery after an interrupted Core replacement/);
  assert.match(source, /pipeline-recovery-status\.mjs --mark-deployment-complete/);
  assert.match(source, /export MEMORY_CORE_IMAGE="\$target_core_image_id"/);
  assert.match(source, /Recovered Core image does not match the immutable target digest/);
  assert.match(source, /up -d --no-deps memory-hub proxy/);
});

test("fresh snapshot precedes stop, restore, and replacement startup", () => {
  const snapshot = source.indexOf("node /tmp/snapshot-pipeline-recovery.mjs");
  const stop = source.indexOf('stop memory-core', snapshot);
  const apply = source.indexOf('\"${recovery_runner[@]}\"', stop);
  const recreate = source.indexOf('--force-recreate memory-core', apply);
  assert.ok(snapshot >= 0, "snapshot command missing");
  assert.ok(stop > snapshot, "Core must stop only after a fresh snapshot");
  assert.ok(apply > stop, "offline restore must happen after Core stops");
  assert.ok(recreate > apply, "replacement must start only after restore");
});

test("legacy env values cannot silently pause or auto-release recovery", () => {
  assert.match(source, /export PIPELINE_WORKER_PAUSED=false/);
  assert.match(source, /export PIPELINE_L1_AUTO_DRAIN=true/);
  assert.match(source, /export PIPELINE_RECOVERY_AUTO_RESUME=false/);
});
