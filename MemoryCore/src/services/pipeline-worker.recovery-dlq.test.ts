import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { PipelineWorker, type TaskExecutor } from "./pipeline-worker.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function recoveryLockTask(id: string, lockRetryCount: number, type: "L1" | "flush" = "L1") {
  return {
    id,
    type,
    instanceId: "default",
    sessionId: "session-lock",
    teamId: "team-a",
    agentId: "agent-a",
    priority: -1,
    data: {
      instanceId: "default",
      teamId: "team-a",
      agentId: "agent-a",
      recoveryAwaitingApproval: true,
      recoveryBatchLimit: 9,
      lockRetryCount,
    },
    createdAt: 1,
  } as const;
}

describe("PipelineWorker recovery exhaustion", () => {
  it("holds a trigger that arrives after the recovery read but before ACK", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-post-read-trigger-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    const ordinaryAfterRead = {
      id: "L1-ordinary-after-recovery-read",
      type: "L1" as const,
      instanceId: "default",
      sessionId: "session-race",
      teamId: "team-a",
      agentId: "agent-a",
      priority: 0,
      data: { instanceId: "default", teamId: "team-a", agentId: "agent-a" },
      createdAt: 2,
    };
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => {
        // Simulate new L0 notification after runL1WithStore's final read but
        // before PipelineWorker ACKs the approved recovery task.
        await backend.enqueueTask(ordinaryAfterRead);
      }),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      maxRetries: 1,
      lockRenewIntervalMs: 60_000,
    });
    await backend.holdTask({
      id: "L1-recovery-race",
      type: "L1",
      instanceId: "default",
      sessionId: "session-race",
      teamId: "team-a",
      agentId: "agent-a",
      priority: -1,
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
      createdAt: 1,
    });
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-race-initial",
    });

    await worker.start();
    for (let i = 0; i < 100 && worker.getMetrics().tasksCompleted === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await worker.stop();

    expect(executor.executeL1).toHaveBeenCalledTimes(1);
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(await backend.listHeldTasks()).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^L1-recovery-dirty-[0-9a-f]{24}$/),
        data: expect.objectContaining({
          recovery: true,
          recoveryAwaitingApproval: true,
          recoveryBatchLimit: 1,
          recoveryDirtyAfterInFlight: true,
        }),
      }),
    ]);
    expect(await backend.consumeTask("worker-without-race-approval")).toBeNull();
    await backend.destroy();
  });

  it("returns an exhausted recovery lock conflict to held without a runnable requeue", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-lock-exhausted-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    await backend.holdTask(recoveryLockTask("recovery-lock-exhausted", 15));
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-lock-exhausted",
    });
    const acquireLock = vi.spyOn(backend, "acquireLock").mockResolvedValue(false);
    const enqueueTask = vi.spyOn(backend, "enqueueTask");
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      lockTtlMs: 0,
      lockRenewIntervalMs: 60_000,
    });

    await worker.start();
    for (let i = 0; i < 100 && (await backend.listHeldTasks()).length === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await worker.stop();

    expect(acquireLock).toHaveBeenCalledTimes(1);
    expect(enqueueTask).not.toHaveBeenCalled();
    expect(executor.executeL1).not.toHaveBeenCalled();
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(await backend.listHeldTasks()).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^L1-recovery-lock-[0-9a-f]{24}-16$/),
        type: "L1",
        data: expect.objectContaining({
          recovery: true,
          recoveryAwaitingApproval: true,
          recoveryBatchLimit: 1,
          lockRetryCount: 16,
        }),
      }),
    ]);
    await backend.destroy();
  });

  it("never depends on runnable requeue when recovery lock acquisition fails", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-lock-no-requeue-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    await backend.holdTask(recoveryLockTask("recovery-flush-lock", 0, "flush"));
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-lock-no-requeue",
    });
    vi.spyOn(backend, "acquireLock").mockResolvedValue(false);
    const enqueueTask = vi.spyOn(backend, "enqueueTask")
      .mockRejectedValue(new Error("synthetic runnable requeue failure"));
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      lockTtlMs: 0,
      lockRenewIntervalMs: 60_000,
    });

    await worker.start();
    for (let i = 0; i < 100 && (await backend.listHeldTasks()).length === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await worker.stop();

    expect(enqueueTask).not.toHaveBeenCalled();
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(await backend.listHeldTasks()).toEqual([
      expect.objectContaining({
        type: "L1",
        data: expect.objectContaining({
          recovery: true,
          recoveryAwaitingApproval: true,
          recoveryBatchLimit: 1,
          lockRetryCount: 1,
        }),
      }),
    ]);
    await backend.destroy();
  });

  it("preserves the original recovery lease when atomic lock-conflict hold fails", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-lock-hold-failure-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    await backend.holdTask(recoveryLockTask("recovery-lock-hold-failure", 0));
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-lock-hold-failure",
    });
    vi.spyOn(backend, "acquireLock").mockResolvedValue(false);
    vi.spyOn(backend, "holdTaskAndAck").mockRejectedValue(new Error("synthetic persist failure"));
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      lockTtlMs: 0,
      lockRenewIntervalMs: 60_000,
    });

    await worker.start();
    for (let i = 0; i < 100 && worker.getMetrics().lockConflicts === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    await worker.stop();

    expect(executor.executeL1).not.toHaveBeenCalled();
    expect(backend.getSnapshot()).toMatchObject({ queue: 0, inFlight: 1, held: 0 });
    await backend.destroy();
  });

  it("atomically holds a recoverable L1 failure until a new release approval", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-retry-held-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const backend = new LocalStateBackend({ persistencePath: statePath });
    await backend.initialize();
    let cursorAdvanced = false;
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => {
        cursorAdvanced = true;
        throw new Error("synthetic failure after cursor commit");
      }),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      maxRetries: 1,
      retryBaseDelayMs: 1,
      lockRenewIntervalMs: 60_000,
    });
    await backend.holdTask({
      id: "L1-recovery-retry-root",
      type: "L1",
      instanceId: "default",
      sessionId: "session-retry",
      teamId: "team-a",
      agentId: "agent-a",
      priority: -1,
      data: { recoveryAwaitingApproval: true, recoveryBatchLimit: 9 },
      createdAt: 1,
    });
    await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-initial-retry",
    });

    await worker.start();
    for (let i = 0; i < 100 && (await backend.listHeldTasks()).length === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    await worker.stop();

    expect(cursorAdvanced).toBe(true);
    expect(executor.executeL1).toHaveBeenCalledTimes(1);
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(await backend.consumeTask("worker-without-approval")).toBeNull();
    const held = await backend.listHeldTasks();
    expect(held).toHaveLength(1);
    expect(held[0].id).toMatch(/^L1-recovery-retry-[0-9a-f]{24}-1$/);
    expect(held[0].data).toMatchObject({
      recovery: true,
      recoveryAwaitingApproval: true,
      recoveryBatchLimit: 1,
      retryCount: 1,
    });

    expect(await backend.releaseHeldTasks({
      includeRecovery: true,
      recoveryOnly: true,
      maxTasks: 1,
      releaseId: "approval-after-retry",
    })).toBe(1);
    const approved = await backend.consumeTask("worker-after-approval");
    expect(approved?.id).toBe(held[0].id);
    await backend.ackTask(held[0].id);
    await backend.destroy();
  });

  it("atomically returns an exhausted recovery task to durable held state", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const dir = mkdtempSync(join(tmpdir(), "tdai-recovery-dlq-"));
    cleanupPaths.push(dir);
    const statePath = join(dir, "pipeline-state.json");
    const first = new LocalStateBackend({ persistencePath: statePath });
    await first.initialize();
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => { throw new Error("synthetic upstream failure"); }),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(first, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      maxRetries: 0,
      lockRenewIntervalMs: 60_000,
    });
    await first.enqueueTask({
      id: "L1-recovery-root",
      type: "L1",
      instanceId: "default",
      sessionId: "session-a",
      teamId: "team-a",
      agentId: "agent-a",
      priority: -1,
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
      createdAt: 1,
    });

    await worker.start();
    for (let i = 0; i < 100 && worker.getMetrics().tasksDeadLettered === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    expect(worker.getMetrics().tasksDeadLettered).toBe(1);
    await worker.stop();
    await first.destroy();

    const second = new LocalStateBackend({ persistencePath: statePath });
    await second.initialize();
    expect(await second.listQueuedTasks()).toEqual([]);
    const held = await second.listHeldTasks();
    expect(held).toHaveLength(1);
    expect(held[0].id).toMatch(/^L1-recovery-failed-[0-9a-f]{24}$/);
    expect(held[0].data).toMatchObject({
      recovery: true,
      recoveryAwaitingApproval: true,
      recoveryBatchLimit: 1,
      retryExhausted: true,
      retryCount: 0,
    });
    expect(held[0].data?.lastErrorDigest).toMatch(/^[0-9a-f]{64}$/);
    await second.destroy();
  });
});
