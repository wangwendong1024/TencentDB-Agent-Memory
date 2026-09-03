import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { PipelineWorker, type TaskExecutor } from "./pipeline-worker.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("PipelineWorker L1 backlog cascade gate", () => {
  it("does not advance L2 or reset the session while an L1 backlog remains", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.updateSessionState("default", "session-a", { conversation_count: 4 }, "team-a", "agent-a");

    const onL1Complete = vi.fn(async () => undefined);
    const executor: TaskExecutor = {
      async executeL1(task) {
        (task as TaskPayload & { _l1BacklogRemaining?: boolean })._l1BacklogRemaining = true;
      },
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      lockRenewIntervalMs: 60_000,
      onL1Complete,
    });
    await backend.enqueueTask({
      id: "l1-backlog",
      type: "L1",
      instanceId: "default",
      sessionId: "session-a",
      teamId: "team-a",
      agentId: "agent-a",
      priority: 0,
      data: { instanceId: "default" },
      createdAt: Date.now(),
    });

    await worker.start();
    for (let i = 0; i < 50 && worker.getMetrics().tasksCompleted === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }

    expect(worker.getMetrics().tasksCompleted).toBe(1);
    expect(onL1Complete).not.toHaveBeenCalled();
    expect(await backend.getSessionState("default", "session-a", "team-a", "agent-a"))
      .toMatchObject({ conversation_count: 4 });

    await worker.stop();
    await backend.destroy();
  });

  it("never cascades a recovery L1 task into unbounded historical L2/L3 work", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "false");
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.updateSessionState("default", "session-recovery", {
      conversation_count: 4,
    }, "team-a", "agent-a");

    const onL1Complete = vi.fn(async () => undefined);
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      lockRenewIntervalMs: 60_000,
      onL1Complete,
    });
    await backend.enqueueTask({
      id: "l1-recovery",
      type: "L1",
      instanceId: "default",
      sessionId: "session-recovery",
      teamId: "team-a",
      agentId: "agent-a",
      priority: 0,
      data: { instanceId: "default", recovery: true, recoveryBatchLimit: 1 },
      createdAt: Date.now(),
    });

    await worker.start();
    for (let i = 0; i < 50 && worker.getMetrics().tasksCompleted === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }

    expect(worker.getMetrics().tasksCompleted).toBe(1);
    expect(onL1Complete).not.toHaveBeenCalled();
    expect(await backend.getSessionState(
      "default",
      "session-recovery",
      "team-a",
      "agent-a",
    )).toMatchObject({ conversation_count: 4 });

    await worker.stop();
    await backend.destroy();
  });
});
