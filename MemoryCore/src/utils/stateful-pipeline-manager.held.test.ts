import { describe, expect, it } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { StatefulPipelineManager } from "./stateful-pipeline-manager.js";

const config = {
  everyNConversations: 10,
  enableWarmup: false,
  l1: { idleTimeoutSeconds: 600 },
  l2: {
    delayAfterL1Seconds: 60,
    minIntervalSeconds: 60,
    maxIntervalSeconds: 3600,
    sessionActiveWindowHours: 24,
  },
};

describe("StatefulPipelineManager durable held successors", () => {
  it("uses a bounded stable root and a new generation for every release", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    const manager = new StatefulPipelineManager(config, backend, "default");
    const original: TaskPayload = {
      id: "L1-recovery-root",
      type: "L1",
      instanceId: "default",
      sessionId: "session-a",
      teamId: "team-a",
      agentId: "agent-a",
      priority: 0,
      data: {
        recovery: true,
        recoveryAwaitingApproval: true,
        recoveryBatchLimit: 1,
      },
      createdAt: 1,
    };
    await backend.enqueueTask(original);
    const firstLease = await backend.consumeTask("worker-a");
    await manager.holdL1Drain(
      "session-a",
      "default",
      "team-a",
      "agent-a",
      { ...firstLease?.data, heldFromTaskId: firstLease?.id },
      (firstLease as TaskPayload & { _msgId: string })._msgId,
    );

    const firstHeld = (await backend.listHeldTasks())[0];
    expect(firstHeld.id).toMatch(/^L1-held-[0-9a-f]{24}-1$/);
    expect(firstHeld.data).toMatchObject({
      heldRootTaskId: "L1-recovery-root",
      heldGeneration: 1,
    });

    expect(await backend.releaseHeldTasks({ includeRecovery: true, recoveryOnly: true, maxTasks: 1 }))
      .toBe(1);
    const secondLease = await backend.consumeTask("worker-b");
    await manager.holdL1Drain(
      "session-a",
      "default",
      "team-a",
      "agent-a",
      { ...secondLease?.data, heldFromTaskId: secondLease?.id },
      (secondLease as TaskPayload & { _msgId: string })._msgId,
    );

    const secondHeld = (await backend.listHeldTasks())[0];
    expect(secondHeld.id).toMatch(/^L1-held-[0-9a-f]{24}-2$/);
    expect(secondHeld.id.length).toBe(firstHeld.id.length);
    expect(secondHeld.data).toMatchObject({
      heldRootTaskId: "L1-recovery-root",
      heldGeneration: 2,
    });
    await backend.destroy();
  });
});
