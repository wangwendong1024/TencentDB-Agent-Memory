import { describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { handlePipelineStatus, type V2RouterDeps } from "./v2-router.js";

function recoveryTask(id: string, teamId: string, agentId: string): TaskPayload {
  return {
    id,
    type: "L1",
    instanceId: "default",
    sessionId: `session-${id}`,
    teamId,
    agentId,
    priority: -1,
    data: { recovery: true, recoveryAwaitingApproval: true, recoveryBatchLimit: 1 },
    createdAt: Date.now(),
  };
}

describe("pipeline downstream recovery fence status", () => {
  it("exposes durable profile fence count and exact scopes", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask(recoveryTask("recovery-b", "team-b", "agent-b"));
    await backend.holdTask(recoveryTask("recovery-a", "team-a", "agent-a"));
    const deps = {
      deployMode: "standalone",
      stateBackend: backend,
      pipelineWorker: { getRunningTasks: vi.fn(() => []) },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as V2RouterDeps;

    const result = await handlePipelineStatus(
      {},
      { apiKey: "test", serviceId: "default" },
      "req-downstream-fences",
      deps,
    );

    expect(result.code).toBe(0);
    expect(result.data).toMatchObject({
      downstream_recovery_fences: {
        count: 2,
        scopes: [
          { instance_id: "default", team_id: "team-a", agent_id: "agent-a" },
          { instance_id: "default", team_id: "team-b", agent_id: "agent-b" },
        ],
      },
    });
    await backend.destroy();
  });
});
