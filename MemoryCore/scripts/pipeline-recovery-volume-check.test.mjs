import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./pipeline-recovery-volume-check.mjs", import.meta.url));

test("offline volume check checkpoints and hashes SQLite databases", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-volume-check-"));
  const db = new DatabaseSync(join(dir, "vectors.db"));
  db.exec("CREATE TABLE sample (id TEXT PRIMARY KEY); INSERT INTO sample VALUES ('ok')");
  db.close();

  try {
    const result = spawnSync(process.execPath, [scriptPath], {
      env: { ...process.env, TDAI_DATA_DIR: dir, PIPELINE_RECOVERY_OFFLINE: "1" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.databaseCount, 1);
    assert.equal(output.databases[0].path, "vectors.db");
    assert.match(output.databases[0].sha256, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline guard is mandatory", () => {
  const result = spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, PIPELINE_RECOVERY_OFFLINE: "0" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing volume verification/);
});
