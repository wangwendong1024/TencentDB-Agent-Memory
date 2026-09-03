import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import { buildPipelineTimerMember } from "../core/state/timer-member.js";
import type { TaskPayload } from "../core/state/types.js";
import { PipelineWorker, type TaskExecutor } from "./pipeline-worker.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function task(
  id: string,
  type: TaskPayload["type"],
  sessionId: string,
  overrides: Partial<TaskPayload> = {},
): TaskPayload {
  return {
    id,
    type,
    instanceId: "default",
    sessionId,
    teamId: "team-a",
    agentId: "agent-a",
    priority: 0,
    data: { instanceId: "default", teamId: "team-a", agentId: "agent-a" },
    createdAt: Date.now(),
    ...overrides,
  };
}

async function processQueued(
  backend: LocalStateBackend,
  worker: PipelineWorker,
  payload: TaskPayload,
): Promise<void> {
  await backend.enqueueTask(payload);
  const leased = await backend.consumeTask(`consumer-${payload.id}`);
  expect(leased?.id).toBe(payload.id);
  await (worker as unknown as { processTask(task: TaskPayload): Promise<void> }).processTask(leased!);
}

describe("PipelineWorker downstream recovery fence", () => {
  it("marks before recovery writes, blocks later L1 cascade, and ACK-skips direct L2/L3", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-worker-downstream-fence-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    const onL1Complete = vi.fn(async () => undefined);
    const onL2Complete = vi.fn(async () => undefined);
    const executor: TaskExecutor = {
      executeL1: vi.fn(async (current) => {
        if (current.id === "recovery-l1") {
          expect(await backend.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
        }
      }),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      workerId: "downstream-fence-worker",
      lockRenewIntervalMs: 60_000,
      onL1Complete,
      onL2Complete,
    });
    const markFence = vi.spyOn(backend, "markDownstreamRecoveryFence");

    const recovery = task("recovery-l1", "L1", "session-recovery", {
      priority: -1,
      data: {
        instanceId: "default",
        teamId: "team-a",
        agentId: "agent-a",
        recoveryAwaitingApproval: true,
        recoveryBatchLimit: 1,
      },
    });
    const directL2 = task("direct-l2", "L2", "profile:team:team-a|agent:agent-a");
    const directL3 = task("direct-l3", "L3", "profile:team:team-a|agent:agent-a");

    const recoveryLock = (worker as unknown as { getLockKey(task: TaskPayload): string | null })
      .getLockKey(recovery);
    expect(recoveryLock).toBe(
      (worker as unknown as { getLockKey(task: TaskPayload): string | null }).getLockKey(directL2),
    );

    await processQueued(backend, worker, recovery);
    expect(markFence).toHaveBeenCalledWith("default", "team-a", "agent-a");
    expect(onL1Complete).not.toHaveBeenCalled();

    await processQueued(backend, worker, task("later-ordinary-l1", "L1", "session-later"));
    expect(executor.executeL1).toHaveBeenCalledTimes(2);
    expect(onL1Complete).not.toHaveBeenCalled();
    expect(await backend.getSessionState("default", "session-later", "team-a", "agent-a"))
      .toMatchObject({ l2_pending_l1_count: 1 });

    await processQueued(backend, worker, directL2);
    await processQueued(backend, worker, directL3);
    expect(executor.executeL2).not.toHaveBeenCalled();
    expect(executor.executeL3).not.toHaveBeenCalled();
    expect(onL2Complete).not.toHaveBeenCalled();
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(backend.getSnapshot().inFlight).toBe(0);
    expect(await backend.hasDownstreamRecoveryFence("default", "team-a", "agent-a")).toBe(true);
    await backend.destroy();
  });

  it("does not arm L2 for fenced backlog batches or block a different profile", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.markDownstreamRecoveryFence("default", "team-a", "agent-a");
    const onL1Complete = vi.fn(async () => undefined);
    const executor: TaskExecutor = {
      executeL1: vi.fn(async (current) => {
        if (current.id === "fenced-backlog") {
          (current as TaskPayload & { _l1BacklogRemaining?: boolean })._l1BacklogRemaining = true;
        }
      }),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      workerId: "downstream-fence-worker",
      lockRenewIntervalMs: 60_000,
      onL1Complete,
    });

    await processQueued(backend, worker, task("fenced-backlog", "L1", "session-backlog"));
    expect(onL1Complete).not.toHaveBeenCalled();

    await processQueued(backend, worker, task("other-profile", "L1", "session-other", {
      teamId: "team-b",
      agentId: "agent-b",
      data: { instanceId: "default", teamId: "team-b", agentId: "agent-b" },
    }));
    expect(onL1Complete).toHaveBeenCalledTimes(1);
    expect(onL1Complete).toHaveBeenCalledWith("session-other", "default", "team-b", "agent-b");
    await backend.destroy();
  });

  it("executes legacy recovery behind an instance-wide wildcard fence", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    const onL1Complete = vi.fn(async () => undefined);
    const onL2Complete = vi.fn(async () => undefined);
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      workerId: "downstream-fence-legacy-worker",
      maxRetries: 0,
      lockRenewIntervalMs: 60_000,
      onL1Complete,
      onL2Complete,
    });
    const legacy = task("legacy-recovery", "L1", "legacy-session", {
      teamId: undefined,
      agentId: undefined,
      data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    });

    await processQueued(backend, worker, legacy);

    expect(executor.executeL1).toHaveBeenCalledTimes(1);
    expect(await backend.hasDownstreamRecoveryFence("default", "any-team", "any-agent")).toBe(true);
    expect(await backend.listDownstreamRecoveryFences()).toEqual([{ instanceId: "default" }]);
    expect(onL1Complete).not.toHaveBeenCalled();

    await processQueued(backend, worker, task(
      "legacy-fenced-l2",
      "L2",
      "profile:team:any-team|agent:any-agent",
      {
        teamId: "any-team",
        agentId: "any-agent",
        data: { instanceId: "default", teamId: "any-team", agentId: "any-agent" },
      },
    ));
    await processQueued(backend, worker, task(
      "legacy-fenced-l3",
      "L3",
      "profile:team:other-team|agent:other-agent",
      {
        teamId: "other-team",
        agentId: "other-agent",
        data: { instanceId: "default", teamId: "other-team", agentId: "other-agent" },
      },
    ));

    expect(executor.executeL2).not.toHaveBeenCalled();
    expect(executor.executeL3).not.toHaveBeenCalled();
    expect(onL2Complete).not.toHaveBeenCalled();
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect(backend.getSnapshot().inFlight).toBe(0);
    await backend.destroy();
  });

  it("ACK-skips late leased L2/L3 callbacks after backend destroy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-worker-destroyed-downstream-fence-"));
    cleanupPaths.push(dir);
    const backend = new LocalStateBackend({ persistencePath: join(dir, "pipeline-state.json") });
    await backend.initialize();
    await backend.markDownstreamRecoveryFence("default", "team-a", "agent-a");
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      workerId: "downstream-fence-destroyed-worker",
      lockRenewIntervalMs: 60_000,
    });
    const l2 = task("late-leased-l2", "L2", "profile:team:team-a|agent:agent-a");
    const l3 = task("late-leased-l3", "L3", "profile:team:team-b|agent:agent-b", {
      teamId: "team-b",
      agentId: "agent-b",
      data: { instanceId: "default", teamId: "team-b", agentId: "agent-b" },
    });
    await backend.enqueueTask(l2);
    const leasedL2 = await backend.consumeTask("late-l2-consumer");
    await backend.enqueueTask(l3);
    const leasedL3 = await backend.consumeTask("late-l3-consumer");
    expect(leasedL2?.id).toBe(l2.id);
    expect(leasedL3?.id).toBe(l3.id);
    await backend.destroy();

    await (worker as unknown as { processTask(task: TaskPayload): Promise<void> }).processTask(leasedL2!);
    await (worker as unknown as { processTask(task: TaskPayload): Promise<void> }).processTask(leasedL3!);

    expect(executor.executeL2).not.toHaveBeenCalled();
    expect(executor.executeL3).not.toHaveBeenCalled();
  });

  it("removes ordinary L1 timers when moving an exhausted task to DLQ", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    const sessionId = "ordinary-dlq-session";
    await backend.setTimer(
      "default",
      buildPipelineTimerMember(sessionId, "L1_idle", { teamId: "team-a", agentId: "agent-a" }),
      Date.now() + 60_000,
    );
    await backend.setTimer(
      "default",
      buildPipelineTimerMember(sessionId, "L2_schedule", { teamId: "team-a", agentId: "agent-a" }),
      Date.now() + 60_000,
    );
    const executor: TaskExecutor = {
      executeL1: vi.fn(async () => { throw new Error("synthetic ordinary failure"); }),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    };
    const worker = new PipelineWorker(backend, executor, {
      workerId: "ordinary-dlq-worker",
      maxRetries: 0,
      lockRenewIntervalMs: 60_000,
    });

    await processQueued(backend, worker, task("ordinary-dlq", "L1", sessionId));

    expect(worker.getMetrics().tasksDeadLettered).toBe(1);
    expect(backend.getSnapshot().timers).toBe(0);
    await backend.destroy();
  });
});
