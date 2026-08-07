import type http from "node:http";
import type {
  AgentEntity,
  TaskAgentEntity,
  TaskEntity,
  TeamMemberEntity,
  UserEntity,
} from "../metadata/types.js";
import { McpAccessError, type AgentMemoryMcpContext } from "./types.js";

export interface McpMetadataLookup {
  isConfiguredMemorySystemUserKey(userKey: string): boolean;
  verifyAuth(userKey: string): Promise<UserEntity | null>;
  getTeamMember(teamId: string, userId: string): Promise<TeamMemberEntity | null>;
  getAgentById(agentId: string): Promise<AgentEntity | null>;
  getTaskById(taskId: string): Promise<TaskEntity | null>;
  listTaskAgents(
    taskId: string,
    pagination: { limit: number; offset: number },
  ): Promise<{ items: TaskAgentEntity[]; total: number; limit: number; offset: number }>;
}

function readHeader(req: http.IncomingMessage, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Authenticate an MCP user_key and bind the request to a fixed Team/Agent
 * scope before the MCP protocol handler sees any tool call.
 */
export async function resolveAgentMemoryMcpContext(
  req: http.IncomingMessage,
  resolveMetadata: (serviceId: string) => Promise<McpMetadataLookup>,
): Promise<AgentMemoryMcpContext> {
  const authorization = readHeader(req, "authorization");
  if (!authorization.startsWith("Bearer ") || !authorization.slice(7).trim()) {
    throw new McpAccessError(401, "Missing Authorization: Bearer <user_key>");
  }

  const userKey = authorization.slice(7).trim();
  const serviceId = readHeader(req, "x-tdai-service-id");
  const teamId = readHeader(req, "x-tdai-team-id");
  const agentId = readHeader(req, "x-tdai-agent-id");
  const sessionId = readHeader(req, "x-tdai-session-id") || undefined;
  const taskId = readHeader(req, "x-tdai-task-id") || undefined;

  const missing = [
    !serviceId ? "x-tdai-service-id" : "",
    !teamId ? "x-tdai-team-id" : "",
    !agentId ? "x-tdai-agent-id" : "",
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new McpAccessError(400, `Missing required MCP headers: ${missing.join(", ")}`);
  }

  const metadata = await resolveMetadata(serviceId);
  if (metadata.isConfiguredMemorySystemUserKey(userKey)) {
    throw new McpAccessError(401, "Invalid MCP user key");
  }
  const user = await metadata.verifyAuth(userKey);
  if (!user || user.status !== "active") {
    throw new McpAccessError(401, "Invalid or inactive MCP user key");
  }

  const membership = await metadata.getTeamMember(teamId, user.user_id);
  if (!membership || membership.status !== "active") {
    throw new McpAccessError(403, "The authenticated user is not an active member of the requested team");
  }

  const agent = await metadata.getAgentById(agentId);
  if (!agent || agent.status !== "active" || agent.team_id !== teamId) {
    throw new McpAccessError(403, "The requested Agent is not active in the requested team");
  }

  if (taskId) {
    const task = await metadata.getTaskById(taskId);
    if (!task || task.team_id !== teamId) {
      throw new McpAccessError(403, "The requested Task does not belong to the requested team");
    }

    let offset = 0;
    let linked = false;
    do {
      const page = await metadata.listTaskAgents(taskId, { limit: 100, offset });
      linked = page.items.some((item) => item.agent_id === agentId && item.status === "active");
      if (linked || page.items.length < 100) break;
      offset += 100;
    } while (offset < 10_000);

    if (!linked) {
      throw new McpAccessError(403, "The requested Agent is not linked to the requested Task");
    }
  }

  return {
    serviceId,
    teamId,
    agentId,
    userId: user.user_id,
    sessionId,
    taskId,
  };
}
