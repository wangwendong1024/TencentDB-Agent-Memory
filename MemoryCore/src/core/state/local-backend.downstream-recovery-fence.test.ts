import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "./local-backend.js";
import type { TaskPayload } from "./types.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function recoveryTask(
  id: string,
  teamId: string,
  agentId: string,
  sessionId = `session-${id}`,
): TaskPayload {
  return {
    id,
    type: "L1",
    instanceId: "default",
    sessionId,
    teamId,
    agentId,
    priority: -1,
    data: {
      instanceId: "default",
      teamId,
      agentId,
      recovery: true,
      recoveryAwaitingApproval: true,
      recoveryBatchLimit: 1,
    },
    createdAt: 1,
  };
}

function legacySnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
    ...overrides,
  };
}

describe("LocalStateBackend downstream recovery fences", () => {
  it("derives a fence from legacy held recovery and keeps it after release, ACK, and restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-downstream-fence-restart-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const recovery = recoveryTask("recovery-held", "team-a", "agent-a");
    writeFileSync(statePath, `${JSON.stringify(legacySnapshot({ heldTasks: [recovery] }), null, 2)}\n`, "utf8");

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    expect(await first.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    expect(await first.listDownstreamRecoveryFences()).toEqual([
      { instanceId: "default", teamId: "team-a", agentId: "agent-a" },
    ]);

    expect(await first.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "downstream-fence-release",
    })).toBe(1);
    expect((await first.consumeTask("worker-a"))?.id).toBe(recovery.id);
    await first.ackTask(recovery.id);
    expect(await first.listHeldTasks()).toEqual([]);
    expect(await first.listQueuedTasks()).toEqual([]);
    expect(await first.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    expect(second.getSnapshot().downstreamRecoveryFences).toBe(1);
    await second.destroy();
  });

  it("derives exact profile fences from queued, in-flight, and held recovery tasks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-downstream-fence-lifecycle-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    writeFileSync(statePath, `${JSON.stringify(legacySnapshot({
      queuedTasks: [recoveryTask("recovery-queued", "team-q", "agent-q")],
      inFlightTasks: [recoveryTask("recovery-in-flight", "team-i", "agent-i")],
      heldTasks: [recoveryTask("recovery-held", "team-h", "agent-h")],
    }), null, 2)}\n`, "utf8");

    const backend = new LocalStateBackend({ persistencePath: statePath });
    await backend.initialize();
    expect(await backend.listDownstreamRecoveryFences()).toEqual([
      { instanceId: "default", teamId: "team-h", agentId: "agent-h" },
      { instanceId: "default", teamId: "team-i", agentId: "agent-i" },
      { instanceId: "default", teamId: "team-q", agentId: "agent-q" },
    ]);
    await backend.destroy();
  });

  it("does not clear a fence through the existing instance purge path", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.markDownstreamRecoveryFence("default", "team-a", "agent-a");
    await backend.markDownstreamRecoveryFence("other", "team-b", "agent-b");

    await backend.purgeInstance("default");

    expect(await backend.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    expect(await backend.listDownstreamRecoveryFences()).toEqual([
      { instanceId: "default", teamId: "team-a", agentId: "agent-a" },
      { instanceId: "other", teamId: "team-b", agentId: "agent-b" },
    ]);
    await backend.destroy();
  });

  it("treats missing legacy profile identity as an instance-wide fail-closed fence", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask({
      ...recoveryTask("legacy-unknown-profile", "team-unused", "agent-unused"),
      teamId: undefined,
      agentId: undefined,
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    });

    expect(await backend.hasDownstreamRecoveryFence("default", "any-team", "any-agent")).toBe(true);
    expect(await backend.hasDownstreamRecoveryFence("other", "any-team", "any-agent")).toBe(false);
    expect(await backend.listDownstreamRecoveryFences()).toEqual([{ instanceId: "default" }]);
    await backend.destroy();
  });

  it("rejects late mutations after destroy without overwriting the reconciled fence snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-downstream-fence-late-mutation-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const backend = new LocalStateBackend({ persistencePath: statePath });
    await backend.initialize();
    await backend.holdTask(recoveryTask("recovery-before-destroy", "team-a", "agent-a"));
    await backend.destroy();
    const digestBefore = createHash("sha256").update(readFileSync(statePath)).digest("hex");

    await expect(backend.updateSessionState("default", "late-session", { conversation_count: 1 }))
      .rejects.toThrow(/destroyed/);
    await expect(backend.setTimer("default", "late-session:L1_idle", Date.now() + 60_000))
      .rejects.toThrow(/destroyed/);
    await expect(backend.enqueueTask({
      id: "late-task",
      type: "L1",
      instanceId: "default",
      sessionId: "late-session",
      priority: 0,
      createdAt: Date.now(),
    })).rejects.toThrow(/destroyed/);
    await expect(backend.ackTask("recovery-before-destroy")).resolves.toBeUndefined();
    expect(await backend.hasDownstreamRecoveryFence("default", "unrelated-team", "unrelated-agent"))
      .toBe(true);
    const digestAfter = createHash("sha256").update(readFileSync(statePath)).digest("hex");
    expect(digestAfter).toBe(digestBefore);

    const reopened = new LocalStateBackend({ persistencePath: statePath });
    await reopened.initialize();
    expect((await reopened.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-before-destroy"]);
    expect(await reopened.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    await reopened.destroy();
  });

  it("keeps the in-memory fence fail-closed when its immediate snapshot write fails", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    vi.spyOn(backend as unknown as { persistSnapshot(): void }, "persistSnapshot")
      .mockImplementationOnce(() => { throw new Error("synthetic snapshot failure"); });

    await expect(backend.markDownstreamRecoveryFence("default", "team-a", "agent-a"))
      .rejects.toThrow("synthetic snapshot failure");

    expect(await backend.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    await backend.destroy();
  });
});
