import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./snapshot-pipeline-recovery.mjs", import.meta.url));

function runScript(dataDir, statusUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, TDAI_DATA_DIR: dataDir, PIPELINE_STATUS_URL: statusUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) reject(new Error(stderr || `snapshot exited ${code}`));
      else resolve(JSON.parse(stdout));
    });
  });
}

test("snapshot records exact queue evidence and selects every durable L0 scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-snapshot-"));
  const db = new DatabaseSync(join(dir, "vectors.db"));
  db.exec(`
    CREATE TABLE l0_conversations (
      record_id TEXT PRIMARY KEY, session_key TEXT, team_id TEXT,
      agent_id TEXT, recorded_at TEXT
    );
    CREATE TABLE l1_records (record_id TEXT PRIMARY KEY, created_time TEXT);
    INSERT INTO l0_conversations VALUES
      ('one', 'same-session', 'team-a', 'agent-a', '2026-09-03T00:00:00.000Z'),
      ('two', 'same-session', 'team-b', 'agent-b', '2026-09-03T00:00:01.000Z');
  `);
  db.close();

  const status = {
    data: {
      l1: {
        queued: 1,
        running: 0,
        queued_sessions: ["same-session"],
        queued_scopes: [{
          instance_id: "default",
          session_id: "same-session",
          team_id: "team-a",
          agent_id: "agent-a",
        }, {
          instance_id: "default",
          session_id: "same-session",
          team_id: "team-a",
          agent_id: "agent-a",
        }],
      },
      l2: { queued: 0, running: 0 },
      l3: { queued: 0, running: 0 },
    },
  };
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(status));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    assert.ok(address && typeof address === "object");
    const result = await runScript(dir, `http://127.0.0.1:${address.port}/v2/pipeline/status`);
    assert.equal(result.queuedSessionCount, 1);
    assert.match(result.consistencyFingerprint, /^[0-9a-f]{64}$/);
    const manifest = JSON.parse(readFileSync(join(dir, ".metadata", "pipeline-recovery.pending.json"), "utf8"));
    assert.equal(manifest.queueSnapshot.scopePrecision, "exact");
    assert.equal(manifest.queueSnapshot.queuedScopes.length, 1);
    assert.equal(manifest.recoverySelectionPolicy, "all-durable-l0-scopes");
    assert.deepEqual(
      manifest.sessions.map((entry) => [entry.teamId, entry.wasQueued, entry.needsRecovery]),
      [["team-a", true, true], ["team-b", false, true]],
    );
    assert.equal(result.selectedSessionCount, 2);
    assert.equal(JSON.stringify(manifest).includes("message body"), false);

    const growingDb = new DatabaseSync(join(dir, "vectors.db"));
    growingDb.exec(`
      INSERT INTO l0_conversations VALUES
        ('three', 'same-session', 'team-a', 'agent-a', '2026-09-03T00:00:02.000Z');
    `);
    growingDb.close();
    const afterSameScopeGrowth = await runScript(
      dir,
      `http://127.0.0.1:${address.port}/v2/pipeline/status`,
    );
    assert.notEqual(afterSameScopeGrowth.consistencyFingerprint, result.consistencyFingerprint);
    assert.equal(afterSameScopeGrowth.l0Total, 3);
    assert.notEqual(afterSameScopeGrowth.sha256, result.sha256);

    const newScopeDb = new DatabaseSync(join(dir, "vectors.db"));
    newScopeDb.exec(`
      INSERT INTO l0_conversations VALUES
        ('four', 'new-session', 'team-c', 'agent-c', '2026-09-03T00:00:03.000Z');
    `);
    newScopeDb.close();
    const afterNewScope = await runScript(
      dir,
      `http://127.0.0.1:${address.port}/v2/pipeline/status`,
    );
    assert.notEqual(afterNewScope.consistencyFingerprint, afterSameScopeGrowth.consistencyFingerprint);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exact scope encoding cannot collapse delimiter-containing tenant IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-scope-encoding-"));
  const db = new DatabaseSync(join(dir, "vectors.db"));
  db.exec(`
    CREATE TABLE l0_conversations (
      record_id TEXT PRIMARY KEY, session_key TEXT, team_id TEXT,
      agent_id TEXT, recorded_at TEXT
    );
    CREATE TABLE l1_records (record_id TEXT PRIMARY KEY, created_time TEXT);
  `);
  const insert = db.prepare("INSERT INTO l0_conversations VALUES (?, ?, ?, ?, ?)");
  insert.run("one", "d", "a\0b", "c", "2026-09-03T00:00:00.000Z");
  insert.run("two", "c\0d", "a", "b", "2026-09-03T00:00:01.000Z");
  db.close();

  const status = { data: {
    l1: {
      queued: 2,
      running: 0,
      queued_sessions: ["d", "c\0d"],
      queued_scopes: [
        { instance_id: "default", session_id: "d", team_id: "a\0b", agent_id: "c" },
        { instance_id: "default", session_id: "c\0d", team_id: "a", agent_id: "b" },
      ],
    },
    l2: { queued: 0, running: 0 },
    l3: { queued: 0, running: 0 },
  } };
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(status));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    assert.ok(address && typeof address === "object");
    await runScript(dir, `http://127.0.0.1:${address.port}/v2/pipeline/status`);
    const manifest = JSON.parse(readFileSync(
      join(dir, ".metadata", "pipeline-recovery.pending.json"),
      "utf8",
    ));
    assert.equal(manifest.queueSnapshot.queuedScopes.length, 2);
    assert.equal(manifest.sessions.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy status fails closed when one queued session id spans multiple scopes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-legacy-"));
  const db = new DatabaseSync(join(dir, "vectors.db"));
  db.exec(`
    CREATE TABLE l0_conversations (
      record_id TEXT PRIMARY KEY, session_key TEXT, team_id TEXT,
      agent_id TEXT, recorded_at TEXT
    );
    CREATE TABLE l1_records (record_id TEXT PRIMARY KEY, created_time TEXT);
    INSERT INTO l0_conversations VALUES
      ('one', 'shared', 'team-a', 'agent-a', '2026-09-03T00:00:00.000Z'),
      ('two', 'shared', 'team-b', 'agent-b', '2026-09-03T00:00:01.000Z');
  `);
  db.close();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: {
      l1: { queued: 1, running: 0, queued_sessions: ["shared"] },
      l2: { queued: 0, running: 0 },
      l3: { queued: 0, running: 0 },
    } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    assert.ok(address && typeof address === "object");
    await assert.rejects(
      runScript(dir, `http://127.0.0.1:${address.port}/v2/pipeline/status`),
      /legacy pipeline status maps 1 queued session id\(s\) to multiple tenancy scopes/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot refuses queued or held downstream work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-downstream-"));
  const db = new DatabaseSync(join(dir, "vectors.db"));
  db.exec(`
    CREATE TABLE l0_conversations (
      record_id TEXT PRIMARY KEY, session_key TEXT, team_id TEXT,
      agent_id TEXT, recorded_at TEXT
    );
    CREATE TABLE l1_records (record_id TEXT PRIMARY KEY, created_time TEXT);
  `);
  db.close();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: {
      l1: { queued: 0, running: 0, held: 0 },
      l2: { queued: 0, running: 0, held: 1 },
      l3: { queued: 0, running: 0, held: 0 },
    } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();

  try {
    assert.ok(address && typeof address === "object");
    await assert.rejects(
      runScript(dir, `http://127.0.0.1:${address.port}/v2/pipeline/status`),
      /refusing to lose 1 queued\/held L2\/L3 task/,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
