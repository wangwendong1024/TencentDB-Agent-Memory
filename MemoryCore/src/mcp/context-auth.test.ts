import type http from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  resolveAgentMemoryMcpContext,
  type McpMetadataLookup,
} from "./context-auth.js";
import { McpAccessError } from "./types.js";

function request(headers: Record<string, string>): http.IncomingMessage {
  return { headers } as unknown as http.IncomingMessage;
}

function metadata(overrides: Partial<McpMetadataLookup> = {}): McpMetadataLookup {
  return {
    isConfiguredMemorySystemUserKey: vi.fn(() => false),
    verifyAuth: vi.fn(async () => ({ user_id: "user-1", status: "active" })),
    getTeamMember: vi.fn(async () => ({ user_id: "user-1", team_id: "team-1", status: "active" })),
    getAgentById: vi.fn(async () => ({ agent_id: "agent-1", team_id: "team-1", status: "active" })),
    getTaskById: vi.fn(async () => ({ task_id: "task-1", team_id: "team-1", status: "running" })),
    listTaskAgents: vi.fn(async () => ({
      items: [{ agent_id: "agent-1", task_id: "task-1", status: "active" }],
      total: 1,
      limit: 100,
      offset: 0,
    })),
    ...overrides,
  } as unknown as McpMetadataLookup;
}

const validHeaders = {
  authorization: "Bearer test-user-key",
  "x-tdai-service-id": "default",
  "x-tdai-team-id": "team-1",
  "x-tdai-agent-id": "agent-1",
  "x-tdai-session-id": "session-1",
  "x-tdai-task-id": "task-1",
};

describe("resolveAgentMemoryMcpContext", () => {
  it("derives user_id from the key and validates the Task-Agent binding", async () => {
    const service = metadata();
    const result = await resolveAgentMemoryMcpContext(
      request(validHeaders),
      async (serviceId) => {
        expect(serviceId).toBe("default");
        return service;
      },
    );

    expect(result).toEqual({
      serviceId: "default",
      teamId: "team-1",
      agentId: "agent-1",
      userId: "user-1",
      sessionId: "session-1",
      taskId: "task-1",
    });
    expect(service.verifyAuth).toHaveBeenCalledWith("test-user-key");
  });

  it("rejects a user who is not an active Team member", async () => {
    const service = metadata({
      getTeamMember: vi.fn(async () => null),
    });

    await expect(resolveAgentMemoryMcpContext(
      request(validHeaders),
      async () => service,
    )).rejects.toMatchObject<McpAccessError>({ statusCode: 403 });
  });

  it("rejects a Task that is not linked to the bound Agent", async () => {
    const service = metadata({
      listTaskAgents: vi.fn(async () => ({
        items: [],
        total: 0,
        limit: 100,
        offset: 0,
      })),
    });

    await expect(resolveAgentMemoryMcpContext(
      request(validHeaders),
      async () => service,
    )).rejects.toMatchObject<McpAccessError>({ statusCode: 403 });
  });
});
