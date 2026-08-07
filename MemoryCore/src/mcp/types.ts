import type http from "node:http";
import type { Logger } from "../core/types.js";

export interface AgentMemoryMcpContext {
  serviceId: string;
  teamId: string;
  agentId: string;
  userId: string;
  sessionId?: string;
  taskId?: string;
}

export interface AgentMemoryCoreApi {
  invoke(pathname: string, body: Record<string, unknown>): Promise<unknown>;
}

export interface AgentMemoryMcpHandlerOptions {
  allowedOrigins: string[];
  maxResultChars: number;
  logger: Logger;
  resolveContext(req: http.IncomingMessage): Promise<AgentMemoryMcpContext>;
  createCoreApi(context: AgentMemoryMcpContext): AgentMemoryCoreApi;
}

export class McpAccessError extends Error {
  constructor(
    readonly statusCode: 400 | 401 | 403,
    message: string,
  ) {
    super(message);
    this.name = "McpAccessError";
  }
}
