import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const scriptPath = fileURLToPath(new URL("./restore-pipeline-recovery.mjs", import.meta.url));

function run(dataDir, ...args) {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, TDAI_DATA_DIR: dataDir, PIPELINE_RECOVERY_OFFLINE: "1" },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("recovery restore is bounded, persistent, and idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-restore-"));
  const manifestPath = join(dir, ".metadata", "pipeline-recovery.pending.json");
  const statePath = join(dir, ".metadata", "pipeline-state.json");
  mkdirSync(dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T01:31:56.855Z",
    source: { instanceId: "default" },
    sessions: [
      { sessionId: "session-a", teamId: "team-1", agentId: "agent-1", wasQueued: true },
      { sessionId: "session-b", teamId: "team-1", agentId: "agent-1", wasQueued: true },
      { sessionId: "session-c", teamId: "team-1", agentId: "agent-1", wasQueued: false },
    ],
  }), "utf8");

  try {
    const dryRun = run(dir, "--dry-run");
    assert.deepEqual(
      { selectedSessions: dryRun.selectedSessions, addedTasks: dryRun.addedTasks },
      { selectedSessions: 2, addedTasks: 2 },
    );

    const first = run(dir);
    assert.equal(first.addedTasks, 2);
    assert.ok(first.receiptPath);
    assert.equal(JSON.parse(readFileSync(first.receiptPath, "utf8")).pipelineStateSha256, first.sha256);
    assert.equal(
      JSON.parse(readFileSync(join(dir, ".metadata", "pipeline-recovery.last-receipt.json"), "utf8"))
        .recoveryApplicationKey,
      first.recoveryApplicationKey,
    );
    const immutableReceipt = readFileSync(first.receiptPath, "utf8");
    const second = run(dir);
    assert.equal(second.addedTasks, 0);
    assert.equal(second.receiptReused, true);
    assert.equal(readFileSync(first.receiptPath, "utf8"), immutableReceipt);

    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.queuedTasks.length, 0);
    assert.equal(state.heldTasks.length, 2);
    assert.deepEqual(state.releaseOperations, []);
    assert.ok(state.heldTasks.every((task) =>
      task.data.recoveryBatchLimit === 1
      && task.data.recoveryAwaitingApproval === true,
    ));

    const all = run(dir, "--all-sessions");
    assert.equal(all.addedTasks, 1);
    const afterAll = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(afterAll.heldTasks.length, 3);

    // Completion removes queue entries, but the applied-mode ledger must keep
    // the same manifest from being replayed on a later restart.
    afterAll.queuedTasks = [];
    afterAll.inFlightTasks = [];
    afterAll.heldTasks = [];
    writeFileSync(statePath, JSON.stringify(afterAll), "utf8");
    assert.equal(run(dir).addedTasks, 0);
    assert.equal(run(dir, "--all-sessions").addedTasks, 0);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).heldTasks.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery restore refuses a live state replacement", () => {
  const result = spawnSync(process.execPath, [scriptPath], {
    env: { ...process.env, PIPELINE_RECOVERY_OFFLINE: "0" },
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing live state replacement/);
});

test("a fresh manifest cannot duplicate an L1 scope already held or queued", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-scope-"));
  const metadataDir = join(dir, ".metadata");
  const manifestPath = join(metadataDir, "pipeline-recovery.pending.json");
  const statePath = join(metadataDir, "pipeline-state.json");
  mkdirSync(metadataDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify({
    schemaVersion: 1,
    savedAt: "2026-09-03T00:00:00.000Z",
    sessionStates: [],
    buffers: [],
    timers: [],
    queuedTasks: [],
    inFlightTasks: [],
    heldTasks: [{
      id: "existing-held",
      type: "L1",
      instanceId: "default",
      sessionId: "session-a",
      teamId: "team-1",
      agentId: "agent-1",
      priority: 0,
      createdAt: 1,
    }],
    appliedRecoveryManifests: [],
    notifiedConversationIds: [],
  }), "utf8");
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T02:00:00.000Z",
    source: { instanceId: "default" },
    sessions: [
      { sessionId: "session-a", teamId: "team-1", agentId: "agent-1", wasQueued: true },
    ],
  }), "utf8");

  try {
    assert.equal(run(dir).addedTasks, 0);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.heldTasks.length, 1);
    assert.equal(state.queuedTasks.length, 0);
    assert.equal(state.appliedRecoveryManifests.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore keeps delimiter-containing tenant scopes distinct", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-scope-encoding-"));
  const metadataDir = join(dir, ".metadata");
  const statePath = join(metadataDir, "pipeline-state.json");
  mkdirSync(metadataDir, { recursive: true });
  writeFileSync(join(metadataDir, "pipeline-recovery.pending.json"), JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T02:00:00.000Z",
    source: { instanceId: "default" },
    recoverySelectionPolicy: "all-durable-l0-scopes",
    sessions: [
      { sessionId: "d", teamId: "a\0b", agentId: "c", needsRecovery: true },
      { sessionId: "c\0d", teamId: "a", agentId: "b", needsRecovery: true },
    ],
  }), "utf8");

  try {
    const result = run(dir);
    assert.equal(result.selectedSessions, 2);
    assert.equal(result.addedTasks, 2);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.heldTasks.length, 2);
    assert.equal(new Set(state.heldTasks.map((task) => task.id)).size, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restore preserves whitespace-distinct tenant scope IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-scope-whitespace-"));
  const metadataDir = join(dir, ".metadata");
  const statePath = join(metadataDir, "pipeline-state.json");
  mkdirSync(metadataDir, { recursive: true });
  writeFileSync(join(metadataDir, "pipeline-recovery.pending.json"), JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T02:00:00.000Z",
    source: { instanceId: "default" },
    recoverySelectionPolicy: "all-durable-l0-scopes",
    sessions: [
      { sessionId: "session", teamId: "team", agentId: "agent", needsRecovery: true },
      { sessionId: "session ", teamId: "team", agentId: "agent", needsRecovery: true },
      { sessionId: "session", teamId: " team", agentId: "agent", needsRecovery: true },
      { sessionId: "session", teamId: "team", agentId: "agent ", needsRecovery: true },
    ],
  }), "utf8");

  try {
    const result = run(dir);
    assert.equal(result.selectedSessions, 4);
    assert.equal(result.addedTasks, 4);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(state.heldTasks.length, 4);
    assert.equal(new Set(state.heldTasks.map((task) => task.id)).size, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L0 growth after the live snapshot is conservatively recovered", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-freeze-race-"));
  const metadataDir = join(dir, ".metadata");
  mkdirSync(metadataDir, { recursive: true });
  writeFileSync(join(metadataDir, "pipeline-recovery.pending.json"), JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T02:00:00.000Z",
    source: { instanceId: "default" },
    queueSnapshot: { queuedL1Count: 0 },
    sessions: [{
      sessionId: "session-late",
      teamId: "team-1",
      agentId: "agent-1",
      l0Count: 1,
      wasQueued: false,
    }],
  }), "utf8");
  const db = new DatabaseSync(join(dir, "vectors.db"));
  db.exec(`
    CREATE TABLE l0_conversations (
      record_id TEXT PRIMARY KEY, session_key TEXT, team_id TEXT,
      agent_id TEXT, recorded_at TEXT
    );
    INSERT INTO l0_conversations VALUES
      ('one', 'session-late', 'team-1', 'agent-1', '2026-09-03T00:00:00.000Z'),
      ('two', 'session-late', 'team-1', 'agent-1', '2026-09-03T00:00:01.000Z');
  `);
  db.close();

  try {
    const result = run(dir);
    assert.equal(result.selectedSessions, 1);
    assert.equal(result.addedTasks, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new manifests restore scopes hidden behind legacy timers or buffers", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-hidden-scope-"));
  const metadataDir = join(dir, ".metadata");
  mkdirSync(metadataDir, { recursive: true });
  writeFileSync(join(metadataDir, "pipeline-recovery.pending.json"), JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T02:00:00.000Z",
    source: { instanceId: "default" },
    recoverySelectionPolicy: "all-durable-l0-scopes",
    queueSnapshot: { queuedL1Count: 0 },
    sessions: [{
      sessionId: "timer-only",
      teamId: "team-1",
      agentId: "agent-1",
      l0Count: 1,
      needsRecovery: true,
      wasQueued: false,
    }],
  }), "utf8");

  try {
    const result = run(dir);
    assert.equal(result.selectedSessions, 1);
    assert.equal(result.addedTasks, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an applied manifest remains verifiable if the configured limit later falls", () => {
  const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-applied-limit-"));
  const metadataDir = join(dir, ".metadata");
  mkdirSync(metadataDir, { recursive: true });
  writeFileSync(join(metadataDir, "pipeline-recovery.pending.json"), JSON.stringify({
    schemaVersion: 1,
    createdAt: "2026-09-03T02:00:00.000Z",
    source: { instanceId: "default" },
    sessions: [
      { sessionId: "one", needsRecovery: true },
      { sessionId: "two", needsRecovery: true },
    ],
  }), "utf8");

  try {
    const first = spawnSync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        TDAI_DATA_DIR: dir,
        PIPELINE_RECOVERY_OFFLINE: "1",
        PIPELINE_RECOVERY_MAX_SESSIONS: "2",
      },
      encoding: "utf8",
    });
    assert.equal(first.status, 0, first.stderr);
    const verify = spawnSync(process.execPath, [scriptPath, "--dry-run"], {
      env: {
        ...process.env,
        TDAI_DATA_DIR: dir,
        PIPELINE_RECOVERY_OFFLINE: "1",
        PIPELINE_RECOVERY_MAX_SESSIONS: "1",
      },
      encoding: "utf8",
    });
    assert.equal(verify.status, 0, verify.stderr);
    assert.equal(JSON.parse(verify.stdout).manifestAlreadyApplied, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
