import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { conversationMessageIdSchema } from "../gateway/v2-schemas.js";
import type { AgentMemoryCoreApi, AgentMemoryMcpContext } from "./types.js";

const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_IDEMPOTENT: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const APPEND_ONLY: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const SCENARIO_PATH = z.string().min(1).max(1024).refine(
  (value) => !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes(".."),
  "path must be a relative scenario path without backslashes or '..' segments",
);

function formatResult(value: unknown, maxResultChars: number): CallToolResult {
  const fullText = JSON.stringify(value, null, 2);
  if (fullText.length <= maxResultChars) {
    return {
      content: [{ type: "text", text: fullText }],
      structuredContent: { result: value },
    };
  }

  const suffix = `\n... truncated (${fullText.length} total characters)`;
  const preview = fullText.slice(0, Math.max(0, maxResultChars - suffix.length)) + suffix;
  return {
    content: [{ type: "text", text: preview }],
    structuredContent: {
      truncated: true,
      full_length_chars: fullText.length,
      preview,
    },
  };
}

function formatError(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `Agent Memory tool failed: ${message}` }],
    isError: true,
  };
}

function sessionForRead(
  context: AgentMemoryMcpContext,
  input: { session_id?: string; all_sessions?: boolean },
): string | undefined {
  if (input.session_id && input.all_sessions) {
    throw new Error("session_id and all_sessions=true are mutually exclusive");
  }
  if (input.all_sessions) return undefined;
  if (context.sessionId && input.session_id && input.session_id !== context.sessionId) {
    throw new Error("session_id does not match the session bound to this MCP connection");
  }
  return input.session_id ?? context.sessionId;
}

export function createAgentMemoryMcpServer(
  context: AgentMemoryMcpContext,
  coreApi: AgentMemoryCoreApi,
  maxResultChars: number,
): McpServer {
  const server = new McpServer({
    name: "tencentdb-agent-memory",
    version: "1.0.0",
  });

  const run = async (operation: () => Promise<unknown>): Promise<CallToolResult> => {
    try {
      return formatResult(await operation(), maxResultChars);
    } catch (error) {
      return formatError(error);
    }
  };

  server.registerTool("agent_memory_get_context", {
    title: "Get bound Agent Memory context",
    description: "Return the authenticated user, team, agent, session and task bound to this MCP connection. No secret is returned.",
    annotations: READ_ONLY,
  }, async () => formatResult({
    service_id: context.serviceId,
    team_id: context.teamId,
    agent_id: context.agentId,
    user_id: context.userId,
    session_id: context.sessionId ?? null,
    task_id: context.taskId ?? null,
  }, maxResultChars));

  server.registerTool("agent_memory_search_conversations", {
    title: "Search Chat Memory",
    description: "Search L0 conversation messages inside the authenticated team, agent and user scope.",
    inputSchema: {
      query: z.string().min(1).max(2048),
      limit: z.number().int().min(1).max(100).default(10),
      session_id: z.string().min(1).optional(),
      all_sessions: z.boolean().default(false),
      time_start: z.string().datetime().optional(),
      time_end: z.string().datetime().optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/conversation/search", {
    query: input.query,
    limit: input.limit,
    ...(sessionForRead(context, input) ? { session_id: sessionForRead(context, input) } : {}),
    ...(input.time_start ? { time_start: input.time_start } : {}),
    ...(input.time_end ? { time_end: input.time_end } : {}),
  })));

  server.registerTool("agent_memory_list_conversations", {
    title: "List Chat Memory",
    description: "List L0 conversation messages. The bound session is used by default; set all_sessions=true for the bound agent's cross-session view.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
      session_id: z.string().min(1).optional(),
      all_sessions: z.boolean().default(false),
      time_start: z.string().datetime().optional(),
      time_end: z.string().datetime().optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/conversation/query", {
    limit: input.limit,
    offset: input.offset,
    ...(sessionForRead(context, input) ? { session_id: sessionForRead(context, input) } : {}),
    ...(input.time_start ? { time_start: input.time_start } : {}),
    ...(input.time_end ? { time_end: input.time_end } : {}),
  })));

  server.registerTool("agent_memory_add_conversation", {
    title: "Append Chat Memory",
    description: "Append user/assistant messages to L0 Chat Memory. A session_id must be supplied by the tool call or MCP connection header.",
    inputSchema: {
      session_id: z.string().min(1).optional(),
      messages: z.array(z.object({
        id: conversationMessageIdSchema.optional(),
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(8192),
        timestamp: z.string().datetime().optional(),
      })).min(1).max(100),
    },
    annotations: APPEND_ONLY,
  }, async (input) => run(async () => {
    if (context.sessionId && input.session_id && input.session_id !== context.sessionId) {
      throw new Error("session_id does not match the session bound to this MCP connection");
    }
    const sessionId = input.session_id ?? context.sessionId;
    if (!sessionId) throw new Error("session_id is required for agent_memory_add_conversation");
    return coreApi.invoke("/v3/conversation/add", {
      session_id: sessionId,
      messages: input.messages,
    });
  }));

  server.registerTool("agent_memory_search_atomic", {
    title: "Search Atomic Memory",
    description: "Search L1 atomic memories across sessions in the authenticated agent scope.",
    inputSchema: {
      query: z.string().min(1).max(2048),
      limit: z.number().int().min(1).max(100).default(10),
      type: z.enum(["episodic", "persona", "instruction"]).optional(),
      time_start: z.string().datetime().optional(),
      time_end: z.string().datetime().optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/atomic/search", input)));

  server.registerTool("agent_memory_list_atomic", {
    title: "List Atomic Memory",
    description: "List L1 atomic memories across sessions in the authenticated agent scope.",
    inputSchema: {
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
      type: z.enum(["episodic", "persona", "instruction"]).optional(),
      time_start: z.string().datetime().optional(),
      time_end: z.string().datetime().optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/atomic/query", input)));

  server.registerTool("agent_memory_update_atomic", {
    title: "Update Atomic Memory",
    description: "Update an existing L1 atomic memory inside the authenticated agent scope. This tool does not delete memory.",
    inputSchema: {
      id: z.string().min(1),
      content: z.string().min(1).max(8192),
      background: z.string().max(8192).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, async (input) => run(() => coreApi.invoke("/v3/atomic/update", input)));

  server.registerTool("agent_memory_list_scenarios", {
    title: "List Scenario Memory",
    description: "List L2 scenario files in the authenticated team and agent profile scope.",
    inputSchema: {
      path_prefix: SCENARIO_PATH.optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/scenario/ls", input)));

  server.registerTool("agent_memory_read_scenario", {
    title: "Read Scenario Memory",
    description: "Read an L2 scenario file in the authenticated team and agent profile scope.",
    inputSchema: {
      path: SCENARIO_PATH,
      version: z.string().min(1).optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/scenario/read", input)));

  server.registerTool("agent_memory_write_scenario", {
    title: "Update Scenario Memory",
    description: "Update an existing L2 scenario file in the authenticated team and agent profile scope. It does not create or delete files.",
    inputSchema: {
      path: SCENARIO_PATH,
      content: z.string().max(200_000),
      summary: z.string().max(4096).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, async (input) => run(() => coreApi.invoke("/v3/scenario/write", input)));

  server.registerTool("agent_memory_read_core", {
    title: "Read Core Memory",
    description: "Read the L3 core profile in the authenticated team and agent scope.",
    inputSchema: {
      version: z.string().min(1).optional(),
    },
    annotations: READ_ONLY,
  }, async (input) => run(() => coreApi.invoke("/v3/core/read", input)));

  server.registerTool("agent_memory_write_core", {
    title: "Write Core Memory",
    description: "Write the L3 core profile in the authenticated team and agent scope. This tool does not delete memory.",
    inputSchema: {
      content: z.string().max(500_000),
    },
    annotations: WRITE_IDEMPOTENT,
  }, async (input) => run(() => coreApi.invoke("/v3/core/write", input)));

  return server;
}
