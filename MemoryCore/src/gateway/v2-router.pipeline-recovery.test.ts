import { describe, expect, it, vi } from "vitest";
import { LocalStateBackend } from "../core/state/local-backend.js";
import type { TaskPayload } from "../core/state/types.js";
import { handlePipelineRecoveryRelease, type V2RouterDeps } from "./v2-router.js";

function heldTask(
  id: string,
  recovery: boolean,
  overrides: Partial<TaskPayload> = {},
): TaskPayload {
  return {
    id,
    type: "L1",
    instanceId: "default",
    sessionId: `session-${id}`,
    teamId: "team-default",
    agentId: "agent-default",
    priority: 0,
    createdAt: Date.now(),
    data: recovery ? { recoveryAwaitingApproval: true, recoveryBatchLimit: 0 } : {},
    ...overrides,
  };
}

describe("pipeline recovery release", () => {
  it("releases only the explicitly bounded recovery successors", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask(heldTask("ordinary", false));
    await backend.holdTask(heldTask("recovery-a", true));
    await backend.holdTask(heldTask("recovery-b", true));
    const deps = {
      deployMode: "standalone",
      stateBackend: backend,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as V2RouterDeps;

    const result = await handlePipelineRecoveryRelease(
      { release_id: "release-bounded-1", max_sessions: 1 },
      { apiKey: "test", serviceId: "default" },
      "req-release",
      deps,
    );

    expect(result.code).toBe(0);
    expect(result.data).toEqual({
      release_id: "release-bounded-1",
      released: 1,
      approved_max_sessions: 1,
    });
    expect((await backend.listQueuedTasks()).map((task) => task.id)).toEqual(["recovery-a"]);
    expect((await backend.listHeldTasks()).map((task) => task.id)).toEqual(["ordinary", "recovery-b"]);
    await backend.destroy();
  });

  it("rejects an unbounded release", async () => {
    const result = await handlePipelineRecoveryRelease(
      { release_id: "release-invalid-limit", max_sessions: 101 },
      { apiKey: "test", serviceId: "default" },
      "req-release-invalid",
      { deployMode: "standalone" } as unknown as V2RouterDeps,
    );
    expect(result.code).toBe(400);
  });

  it("releases the exact complete scope instead of the first held recovery", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask(heldTask("recovery-first", true, {
      sessionId: "session-first",
      teamId: "team-first",
      agentId: "agent-first",
    }));
    await backend.holdTask(heldTask("recovery-target", true, {
      sessionId: "session-target",
      teamId: "team-target",
      agentId: "agent-target",
    }));
    const deps = {
      deployMode: "standalone",
      stateBackend: backend,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as V2RouterDeps;
    const auth = { apiKey: "test", serviceId: "default" };
    const targetScope = {
      instance_id: "default",
      team_id: "team-target",
      agent_id: "agent-target",
      session_id: "session-target",
    };

    const first = await handlePipelineRecoveryRelease(
      { release_id: "release-exact-1", target_scope: targetScope },
      auth,
      "req-release-exact",
      deps,
    );
    const replay = await handlePipelineRecoveryRelease(
      { release_id: "release-exact-1", max_sessions: 1, target_scope: targetScope },
      auth,
      "req-release-exact-replay",
      deps,
    );
    const changedTarget = await handlePipelineRecoveryRelease(
      {
        release_id: "release-exact-1",
        max_sessions: 1,
        target_scope: {
          instance_id: "default",
          team_id: "team-first",
          agent_id: "agent-first",
          session_id: "session-first",
        },
      },
      auth,
      "req-release-exact-conflict",
      deps,
    );

    expect(first.data).toEqual({
      release_id: "release-exact-1",
      released: 1,
      approved_max_sessions: 1,
      target_scope: targetScope,
    });
    expect(replay.data).toEqual(first.data);
    expect(changedTarget.code).toBe(409);
    expect((await backend.listQueuedTasks()).map((task) => task.id))
      .toEqual(["recovery-target"]);
    expect((await backend.listHeldTasks()).map((task) => task.id))
      .toEqual(["recovery-first"]);
    await backend.destroy();
  });

  it("fails closed for malformed, cross-instance, non-single, or absent exact targets", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask(heldTask("recovery-held", true));
    const deps = {
      deployMode: "standalone",
      stateBackend: backend,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as V2RouterDeps;
    const auth = { apiKey: "test", serviceId: "default" };
    const missingScope = {
      instance_id: "default",
      team_id: "team-missing",
      agent_id: "agent-missing",
      session_id: "session-missing",
    };

    const malformed = await handlePipelineRecoveryRelease(
      { release_id: "release-malformed", target_scope: { session_id: "session-recovery-held" } },
      auth,
      "req-release-malformed",
      deps,
    );
    const nonSingle = await handlePipelineRecoveryRelease(
      { release_id: "release-non-single", max_sessions: 2, target_scope: missingScope },
      auth,
      "req-release-non-single",
      deps,
    );
    const crossInstance = await handlePipelineRecoveryRelease(
      {
        release_id: "release-cross-instance",
        target_scope: { ...missingScope, instance_id: "other" },
      },
      auth,
      "req-release-cross-instance",
      deps,
    );
    const absent = await handlePipelineRecoveryRelease(
      { release_id: "release-absent", target_scope: missingScope },
      auth,
      "req-release-absent",
      deps,
    );

    expect(malformed.code).toBe(400);
    expect(nonSingle.code).toBe(400);
    expect(crossInstance.code).toBe(403);
    expect(absent.code).toBe(409);
    expect(await backend.listQueuedTasks()).toEqual([]);
    expect((await backend.listHeldTasks()).map((task) => task.id))
      .toEqual(["recovery-held"]);
    await backend.destroy();
  });

  it("requires a stable release_id", async () => {
    const result = await handlePipelineRecoveryRelease(
      { max_sessions: 1 },
      { apiKey: "test", serviceId: "default" },
      "req-release-missing-id",
      { deployMode: "standalone" } as unknown as V2RouterDeps,
    );
    expect(result.code).toBe(400);
    expect(result.message).toMatch(/release_id/);
  });

  it("replays the same release and returns 409 when its parameters change", async () => {
    const backend = new LocalStateBackend();
    await backend.initialize();
    await backend.holdTask(heldTask("recovery-a", true));
    await backend.holdTask(heldTask("recovery-b", true));
    const deps = {
      deployMode: "standalone",
      stateBackend: backend,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as V2RouterDeps;
    const auth = { apiKey: "test", serviceId: "default" };

    const first = await handlePipelineRecoveryRelease(
      { release_id: "release-retry-1", max_sessions: 1 },
      auth,
      "req-release-first",
      deps,
    );
    const replay = await handlePipelineRecoveryRelease(
      { release_id: "release-retry-1", max_sessions: 1 },
      auth,
      "req-release-replay",
      deps,
    );
    const conflict = await handlePipelineRecoveryRelease(
      { release_id: "release-retry-1", max_sessions: 2 },
      auth,
      "req-release-conflict",
      deps,
    );

    expect(first.data).toEqual({
      release_id: "release-retry-1",
      released: 1,
      approved_max_sessions: 1,
    });
    expect(replay.data).toEqual(first.data);
    expect(conflict.code).toBe(409);
    expect((await backend.listQueuedTasks()).map((task) => task.id)).toEqual(["recovery-a"]);
    expect((await backend.listHeldTasks()).map((task) => task.id)).toEqual(["recovery-b"]);
    await backend.destroy();
  });
});
