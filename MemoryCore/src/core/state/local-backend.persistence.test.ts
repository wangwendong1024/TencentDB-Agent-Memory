import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalStateBackend } from "./local-backend.js";
import type { TaskPayload } from "./types.js";
import { RecoveryReleaseTargetError, ReleaseOperationConflictError } from "./types.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function task(id: string, createdAt: number): TaskPayload {
  return {
    id,
    type: "L1",
    instanceId: "default",
    sessionId: `session-${id}`,
    teamId: "team-1",
    agentId: "agent-1",
    priority: 0,
    data: { instanceId: "default" },
    createdAt,
  };
}

function scopedTask(
  id: string,
  createdAt: number,
  overrides?: Partial<TaskPayload>,
): TaskPayload {
  return {
    ...task(id, createdAt),
    sessionId: "session-fenced",
    teamId: "team-fenced",
    agentId: "agent-fenced",
    ...overrides,
  };
}

describe("LocalStateBackend durable snapshots", () => {
  it("replays in-flight work after recreate and removes it only after ACK", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.enqueueTask(task("one", 1));
    await first.enqueueTask(task("two", 2));
    const leased = await first.consumeTask("worker-a");
    expect(leased?.id).toBe("one");
    expect((leased as TaskPayload & { _msgId?: string })._msgId).toBe("one");
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect((await second.listQueuedTasks()).map((entry) => entry.id)).toEqual(["one", "two"]);
    const replayed = await second.consumeTask("worker-b");
    expect(replayed?.id).toBe("one");
    await second.ackTask((replayed as TaskPayload & { _msgId: string })._msgId);
    await second.destroy();

    const third = new LocalStateBackend({ persistencePath: statePath });
    await third.initialize();
    expect((await third.listQueuedTasks()).map((entry) => entry.id)).toEqual(["two"]);
    await third.destroy();
  });

  it("restores session counters, buffers, and timers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-session-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const fireAtMs = Date.now() + 60_000;

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.updateSessionState("default", "session-a", { conversation_count: 7 }, "team-a", "agent-a");
    await first.appendBuffer("default", "session-a", "message", "team-a", "agent-a");
    await first.setTimer("default", "session-a:L1_idle", fireAtMs);
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.getSessionState("default", "session-a", "team-a", "agent-a"))
      .toMatchObject({ conversation_count: 7 });
    expect(await second.getBufferLength("default", "session-a", "team-a", "agent-a")).toBe(1);
    expect(await second.getExpiredTimers("default", Date.now())).toEqual([]);
    await second.destroy();
  });

  it("atomically promotes a durable timer and de-duplicates crash replay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-timer-promote-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const timerTask = task("stable-timer-task", 1);
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      sessionStates: [],
      buffers: [],
      timers: [["default:session-a:L1_idle", {
        member: "session-a:L1_idle",
        fireAtMs: Date.now() - 1,
      }]],
      // Simulate a crash snapshot that contains both the expired timer and the
      // deterministic task. Re-promotion must remove only the timer.
      queuedTasks: [timerTask],
      inFlightTasks: [],
      heldTasks: [],
      appliedRecoveryManifests: [],
      notifiedConversationIds: [],
    }), "utf8");

    const backend = new LocalStateBackend({
      persistencePath: statePath,
      onTimerExpired: () => timerTask,
    });
    await backend.initialize();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await backend.listQueuedTasks()).map((entry) => entry.id))
      .toEqual(["stable-timer-task"]);
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    expect(saved.timers).toEqual([]);
    expect(saved.queuedTasks.map((entry: TaskPayload) => entry.id))
      .toEqual(["stable-timer-task"]);
    await backend.destroy();
  });

  it("persists held successors and releases recovery work only with approval", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-held-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.holdTask(task("ordinary-held", 1));
    await first.holdTask({
      ...task("recovery-held", 2),
      data: { instanceId: "default", recoveryAwaitingApproval: true },
    });
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect((await second.listHeldTasks()).map((entry) => entry.id)).toEqual([
      "ordinary-held",
      "recovery-held",
    ]);
    expect(await second.releaseHeldTasks()).toBe(1);
    expect((await second.listQueuedTasks()).map((entry) => entry.id)).toEqual(["ordinary-held"]);
    expect((await second.listHeldTasks()).map((entry) => entry.id)).toEqual(["recovery-held"]);
    expect(await second.releaseHeldTasks({ includeRecovery: true })).toBe(1);
    expect((await second.listQueuedTasks()).map((entry) => entry.id)).toEqual([
      "ordinary-held",
      "recovery-held",
    ]);
    await second.destroy();
  });

  it("persists release operation results and rejects id reuse with different parameters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-release-ledger-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.holdTask({
      ...task("recovery-one", 1),
      data: { recoveryAwaitingApproval: true },
    });
    await first.holdTask({
      ...task("recovery-two", 2),
      data: { recoveryAwaitingApproval: true },
    });
    expect(await first.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "release-op-1",
    })).toBe(1);
    await first.destroy();

    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    expect(saved.releaseOperations).toEqual([expect.objectContaining({
      releaseId: "release-op-1",
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      released: 1,
    })]);

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "release-op-1",
    })).toBe(1);
    expect((await second.listQueuedTasks()).map((entry) => entry.id)).toEqual(["recovery-one"]);
    expect((await second.listHeldTasks()).map((entry) => entry.id)).toEqual(["recovery-two"]);

    await expect(second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 2,
      releaseId: "release-op-1",
    })).rejects.toBeInstanceOf(ReleaseOperationConflictError);
    expect((await second.listQueuedTasks()).map((entry) => entry.id)).toEqual(["recovery-one"]);
    expect((await second.listHeldTasks()).map((entry) => entry.id)).toEqual(["recovery-two"]);
    await second.destroy();
  });

  it("releases only one exact held recovery scope and persists that scope in the idempotency ledger", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-release-exact-scope-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const distractor = {
      ...task("recovery-distractor", 1),
      sessionId: "session-distractor",
      teamId: "team-other",
      agentId: "agent-other",
      data: { recoveryAwaitingApproval: true },
    };
    const target = {
      ...task("recovery-exact-target", 2),
      sessionId: "session-target",
      teamId: "team-target",
      agentId: "agent-target",
      data: { recoveryAwaitingApproval: true },
    };
    const targetScope = {
      instanceId: "default",
      teamId: "team-target",
      agentId: "agent-target",
      sessionId: "session-target",
    };

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.holdTask(distractor);
    await first.holdTask(target);
    expect(await first.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "release-exact-scope-1",
      targetScope,
    })).toBe(1);
    expect((await first.listQueuedTasks()).map((entry) => entry.id))
      .toEqual(["recovery-exact-target"]);
    expect((await first.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-distractor"]);

    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    expect(saved.releaseOperations).toEqual([expect.objectContaining({
      releaseId: "release-exact-scope-1",
      released: 1,
      targetScope,
    })]);
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "release-exact-scope-1",
      targetScope,
    })).toBe(1);
    await expect(second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "release-exact-scope-1",
      targetScope: { ...targetScope, sessionId: "session-other" },
    })).rejects.toBeInstanceOf(ReleaseOperationConflictError);
    await expect(second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "release-exact-scope-missing",
      targetScope: { ...targetScope, sessionId: "session-missing" },
    })).rejects.toBeInstanceOf(RecoveryReleaseTargetError);
    expect((await second.listQueuedTasks()).map((entry) => entry.id))
      .toEqual(["recovery-exact-target"]);
    expect((await second.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-distractor"]);
    await second.destroy();
  });

  it("returns an isolated recovery in-flight task to held after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-inflight-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.holdTask({
      ...task("recovery-inflight", 1),
      data: {
        recovery: true,
        recoveryAwaitingApproval: true,
        recoveryBatchLimit: 1,
      },
    });
    await first.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-before-crash",
    });
    expect((await first.consumeTask("worker-before-crash"))?.id).toBe("recovery-inflight");

    // Do not call first.destroy(): an abrupt process death leaves the durable
    // snapshot with this task in inFlightTasks.
    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.listQueuedTasks()).toEqual([]);
    expect(await second.consumeTask("worker-after-crash")).toBeNull();
    const held = await second.listHeldTasks();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      id: "recovery-inflight",
      data: { recovery: true, recoveryAwaitingApproval: true },
    });

    expect(await second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-after-crash",
    })).toBe(1);
    const approved = await second.consumeTask("worker-after-approval");
    expect(approved?.id).toBe("recovery-inflight");
    await second.ackTask("recovery-inflight");
    await second.destroy();
  });

  it("keeps an in-flight recovery task behind approval on graceful destroy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-destroy-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.holdTask({
      ...task("recovery-during-destroy", 1),
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    });
    await first.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-before-destroy",
    });
    expect((await first.consumeTask("worker-before-destroy"))?.id)
      .toBe("recovery-during-destroy");
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.listQueuedTasks()).toEqual([]);
    expect((await second.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-during-destroy"]);
    expect(await second.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-after-destroy",
    })).toBe(1);
    const approved = await second.consumeTask("worker-after-destroy-approval");
    expect(approved?.id).toBe("recovery-during-destroy");
    await second.ackTask("recovery-during-destroy");
    await second.destroy();
  });

  it("collapses recovery queued retry and in-flight state to held by exact scope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-scope-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const original = {
      ...task("recovery-original", 1),
      sessionId: "session-recovery-scope",
      data: { recovery: true, recoveryAwaitingApproval: true, retryCount: 0 },
    };
    const retry = {
      ...task("recovery-original-retry1", 2),
      sessionId: "session-recovery-scope",
      data: { recovery: true, recoveryAwaitingApproval: true, retryCount: 1 },
    };
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      sessionStates: [],
      buffers: [],
      timers: [],
      queuedTasks: [retry],
      inFlightTasks: [original],
      heldTasks: [],
      appliedRecoveryManifests: [],
      notifiedConversationIds: [],
      releaseOperations: [],
    }), "utf8");

    const withRetry = new LocalStateBackend({ persistencePath: statePath });
    await withRetry.initialize();
    expect(await withRetry.listQueuedTasks()).toEqual([]);
    expect((await withRetry.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-original-retry1"]);
    await withRetry.destroy();

    const heldSuccessor = {
      ...task("recovery-held-successor", 3),
      sessionId: "session-recovery-scope",
      data: { retryCount: 0 },
    };
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.queuedTasks = [retry];
    state.inFlightTasks = [original];
    state.heldTasks = [heldSuccessor];
    writeFileSync(statePath, JSON.stringify(state), "utf8");

    const withHeld = new LocalStateBackend({ persistencePath: statePath });
    await withHeld.initialize();
    expect(await withHeld.listQueuedTasks()).toEqual([]);
    expect(await withHeld.listHeldTasks()).toEqual([
      expect.objectContaining({
        id: "recovery-held-successor",
        data: expect.objectContaining({
          recovery: true,
          recoveryAwaitingApproval: true,
          recoveryBatchLimit: 1,
        }),
      }),
    ]);
    await withHeld.destroy();
  });

  it("atomically replaces an in-flight recovery task with its held successor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-ack-hold-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await first.enqueueTask(task("recovery-original", 1));
    const leased = await first.consumeTask("worker-a");
    expect(leased?.id).toBe("recovery-original");
    await first.holdTaskAndAck({
      ...task("recovery-held", 2),
      data: { instanceId: "default", recoveryAwaitingApproval: true },
    }, "recovery-original");
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.listQueuedTasks()).toEqual([]);
    expect((await second.listHeldTasks()).map((entry) => entry.id)).toEqual(["recovery-held"]);
    await second.destroy();
  });

  it("coalesces threshold and flush triggers behind a held recovery fence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-capture-fence-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    await backend.holdTask(scopedTask("recovery-held-fence", 1, {
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    }));

    const result = await backend.captureAtomic({
      instanceId: "default",
      sessionId: "session-fenced",
      teamId: "team-fenced",
      agentId: "agent-fenced",
      threshold: 1,
      fireAtMs: Date.now() + 60_000,
      timerMember: "session-fenced:L1_idle",
      taskPayload: scopedTask("ordinary-threshold", 2),
      nowMs: Date.now(),
      rounds: 1,
      notificationIds: ["notification-during-held-recovery"],
    });
    expect(result.triggered).toBe(true);
    await backend.enqueueTask(scopedTask("ordinary-flush", 3, { type: "flush" }));

    expect(await backend.listQueuedTasks()).toEqual([]);
    expect((await backend.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-held-fence"]);
    await backend.destroy();
  });

  it("coalesces a top-level scoped L1 behind a data-only legacy recovery fence", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask(scopedTask("legacy-data-only-recovery", 1, {
      teamId: undefined,
      agentId: undefined,
      data: {
        instanceId: "default",
        teamId: "team-fenced",
        agentId: "agent-fenced",
        recovery: true,
        recoveryAwaitingApproval: true,
        recoveryBatchLimit: 1,
      },
    }));

    await backend.enqueueTask(scopedTask("ordinary-top-level-trigger", 2));

    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(await backend.consumeTask("worker-before-approval")).toBeNull();
    expect((await backend.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["legacy-data-only-recovery"]);
    await backend.destroy();
  });

  it("coalesces an expired L1 timer behind a held recovery fence", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-timer-fence-"));
    cleanupPaths.push(dir);
    const timerTask = scopedTask("ordinary-expired-timer", 2, {
      data: { triggeredBy: "timer_scanner" },
    });
    const backend = new LocalStateBackend({
      persistencePath: join(dir, "pipeline-state.json"),
      onTimerExpired: () => timerTask,
    });
    await backend.initialize();
    await backend.holdTask(scopedTask("recovery-held-timer", 1, {
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    }));
    await backend.setTimer("default", "session-fenced:L1_idle", Date.now() - 1);
    for (let i = 0; i < 100 && backend.getSnapshot().timers > 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }

    expect(backend.getSnapshot().timers).toBe(0);
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect((await backend.listHeldTasks()).map((entry) => entry.id))
      .toEqual(["recovery-held-timer"]);
    await backend.destroy();
  });

  it("keeps a dirty trigger held while recovery is in-flight and lifts the fence only after final ACK", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-inflight-fence-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    await backend.holdTask(scopedTask("recovery-active", 1, {
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    }));
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-active-fence",
    });
    expect((await backend.consumeTask("worker-active"))?.id).toBe("recovery-active");

    await backend.enqueueTask(scopedTask("ordinary-after-read", 2));
    expect(await backend.listQueuedTasks()).toEqual([]);
    const dirty = await backend.listHeldTasks();
    expect(dirty).toHaveLength(1);
    expect(dirty[0]).toMatchObject({
      id: expect.stringMatching(/^L1-recovery-dirty-[0-9a-f]{24}$/),
      data: {
        recovery: true,
        recoveryAwaitingApproval: true,
        recoveryBatchLimit: 1,
        recoveryDirtyAfterInFlight: true,
      },
    });

    await backend.ackTask("recovery-active");
    expect(await backend.consumeTask("worker-before-dirty-approval")).toBeNull();
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-dirty-fence",
    });
    const dirtyApproved = await backend.consumeTask("worker-dirty-approved");
    expect(dirtyApproved?.id).toBe(dirty[0].id);
    await backend.ackTask(dirty[0].id);

    await backend.enqueueTask(scopedTask("ordinary-after-final-ack", 3, { type: "flush" }));
    expect((await backend.listQueuedTasks()).map((entry) => entry.id))
      .toEqual(["ordinary-after-final-ack"]);
    await backend.destroy();
  });

  it("atomically replaces recovery with one held successor and removes legacy same-scope runnable work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-recovery-successor-fence-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      sessionStates: [],
      buffers: [],
      timers: [],
      queuedTasks: [scopedTask("legacy-ordinary-runnable", 2)],
      inFlightTasks: [],
      heldTasks: [scopedTask("recovery-held-legacy", 1, {
        data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
      })],
      appliedRecoveryManifests: [],
      notifiedConversationIds: [],
      releaseOperations: [],
    }), "utf8");
    const backend = new LocalStateBackend({ persistencePath: statePath });
    await backend.initialize();
    expect(await backend.listQueuedTasks()).toEqual([]);
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-legacy-sequence",
    });
    expect((await backend.consumeTask("worker-legacy-sequence"))?.id)
      .toBe("recovery-held-legacy");
    await backend.enqueueTask(scopedTask("ordinary-concurrent", 3));
    await backend.holdTaskAndAck(scopedTask("recovery-next", 4, {
      data: { recoveryAwaitingApproval: true, recoveryBatchLimit: 9 },
    }), "recovery-held-legacy");

    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(await backend.listHeldTasks()).toEqual([
      expect.objectContaining({
        id: "recovery-next",
        data: expect.objectContaining({
          recovery: true,
          recoveryAwaitingApproval: true,
          recoveryBatchLimit: 1,
        }),
      }),
    ]);
    await backend.destroy();
  });

  it("preserves the applied recovery ledger across normal state writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-ledger-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    writeFileSync(statePath, JSON.stringify({
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      sessionStates: [],
      buffers: [],
      timers: [],
      queuedTasks: [],
      inFlightTasks: [],
      heldTasks: [],
      appliedRecoveryManifests: ["manifest:queued-sessions"],
    }), "utf8");

    const backend = new LocalStateBackend({ persistencePath: statePath });
    await backend.initialize();
    await backend.updateSessionState("default", "session-ledger", { conversation_count: 1 });
    await backend.destroy();
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    expect(saved.appliedRecoveryManifests).toEqual(["manifest:queued-sessions"]);
  });

  it("deduplicates L0 notifications across recreate without crossing scopes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-notifications-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const capture = (backend: LocalStateBackend, instanceId: string) => backend.captureAtomic({
      instanceId,
      sessionId: "session-a",
      teamId: "team-a",
      agentId: "agent-a",
      threshold: 10,
      fireAtMs: Date.now() + 60_000,
      timerMember: "session-a:L1_idle",
      taskPayload: { ...task(`notify-${instanceId}`, Date.now()), instanceId, sessionId: "session-a" },
      nowMs: Date.now(),
      rounds: 1,
      notificationIds: ["stable-message-id"],
    });

    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    await capture(first, "default");
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    await capture(second, "default");
    expect(await second.getSessionState("default", "session-a", "team-a", "agent-a"))
      .toMatchObject({ conversation_count: 1 });
    await capture(second, "another-instance");
    expect(await second.getSessionState("another-instance", "session-a", "team-a", "agent-a"))
      .toMatchObject({ conversation_count: 1 });
    await second.destroy();
  });

  it("fails closed when the durable snapshot is malformed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-state-bad-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    writeFileSync(statePath, "{not-json", "utf8");

    const backend = new LocalStateBackend({ persistencePath: statePath });
    await expect(backend.initialize()).rejects.toThrow("Cannot parse durable snapshot");
  });
});
