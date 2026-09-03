import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAgentMemoryMcpServer } from "./server.js";
import { handleAgentMemoryMcpRequest } from "./http-handler.js";
import type { AgentMemoryCoreApi, AgentMemoryMcpContext } from "./types.js";

const CONTEXT: AgentMemoryMcpContext = {
  serviceId: "default",
  teamId: "team-1",
  agentId: "agent-1",
  userId: "user-1",
  sessionId: "session-1",
  taskId: "task-1",
};

const silentLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

describe("Agent Memory MCP server", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it("lists the bounded L0-L3 tools and never exposes delete operations", async () => {
    const coreApi: AgentMemoryCoreApi = { invoke: vi.fn(async () => ({})) };
    const server = createAgentMemoryMcpServer(CONTEXT, coreApi, 12_000);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    const result = await client.listTools();
    expect(result.tools).toHaveLength(12);
    expect(result.tools.map((tool) => tool.name)).toContain("agent_memory_add_conversation");
    expect(result.tools.map((tool) => tool.name).some((name) => name.includes("delete"))).toBe(false);
    expect(result.tools.find((tool) => tool.name === "agent_memory_search_conversations")?.annotations)
      .toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("uses the bound session by default and requires an explicit cross-session request", async () => {
    const invoke = vi.fn(async () => ({ messages: [], total: 0 }));
    const server = createAgentMemoryMcpServer(CONTEXT, { invoke }, 12_000);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    await client.callTool({
      name: "agent_memory_list_conversations",
      arguments: {},
    });
    await client.callTool({
      name: "agent_memory_list_conversations",
      arguments: { all_sessions: true },
    });

    expect(invoke).toHaveBeenNthCalledWith(1, "/v3/conversation/query", {
      limit: 20,
      offset: 0,
      session_id: "session-1",
    });
    expect(invoke).toHaveBeenNthCalledWith(2, "/v3/conversation/query", {
      limit: 20,
      offset: 0,
    });

    const mismatch = await client.callTool({
      name: "agent_memory_add_conversation",
      arguments: {
        session_id: "session-forged",
        messages: [{ role: "user", content: "must stay in the bound session" }],
      },
    });
    expect(mismatch.isError).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("preserves a caller-supplied stable message id through the MCP boundary", async () => {
    const invoke = vi.fn(async () => ({ accepted_count: 1 }));
    const server = createAgentMemoryMcpServer(CONTEXT, { invoke }, 12_000);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(async () => {
      await client.close();
      await server.close();
    });

    const message = {
      id: "hook_0123456789abcdef0123456789abcdef",
      role: "user" as const,
      content: "stable retry",
      timestamp: "2026-09-03T00:00:00.000Z",
    };
    const result = await client.callTool({
      name: "agent_memory_add_conversation",
      arguments: { messages: [message] },
    });

    expect(result.isError).not.toBe(true);
    expect(invoke).toHaveBeenCalledWith("/v3/conversation/add", {
      session_id: "session-1",
      messages: [message],
    });

    const invalid = await client.callTool({
      name: "agent_memory_add_conversation",
      arguments: {
        messages: [{ ...message, id: "invalid id with spaces" }],
      },
    });
    expect(invalid.isError).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("completes a real Streamable HTTP MCP handshake", async () => {
    let authorization = "";
    const nodeServer = http.createServer((req, res) => {
      if (req.url !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      void handleAgentMemoryMcpRequest(req, res, {
        allowedOrigins: [],
        maxResultChars: 12_000,
        logger: silentLogger,
        resolveContext: async (request) => {
          authorization = String(request.headers.authorization ?? "");
          return CONTEXT;
        },
        createCoreApi: () => ({ invoke: async () => ({}) }),
      });
    });
    await new Promise<void>((resolve) => nodeServer.listen(0, "127.0.0.1", resolve));
    const address = nodeServer.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");

    const client = new Client({ name: "http-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${address.port}/mcp`),
      {
        requestInit: {
          headers: {
            "Authorization": "Bearer test-user-key",
            "x-tdai-service-id": "default",
            "x-tdai-team-id": "team-1",
            "x-tdai-agent-id": "agent-1",
          },
        },
      },
    );
    await client.connect(transport);
    cleanups.push(async () => {
      await client.close();
      await new Promise<void>((resolve) => nodeServer.close(() => resolve()));
    });

    const contextResult = await client.callTool({
      name: "agent_memory_get_context",
      arguments: {},
    });
    expect(authorization).toBe("Bearer test-user-key");
    expect(contextResult.isError).not.toBe(true);
    expect(contextResult.structuredContent).toMatchObject({
      result: {
        team_id: "team-1",
        agent_id: "agent-1",
        user_id: "user-1",
      },
    });
  });

  it("rejects an unapproved browser Origin before authentication", async () => {
    const resolveContext = vi.fn(async () => CONTEXT);
    const nodeServer = http.createServer((req, res) => {
      void handleAgentMemoryMcpRequest(req, res, {
        allowedOrigins: ["https://allowed.example"],
        maxResultChars: 12_000,
        logger: silentLogger,
        resolveContext,
        createCoreApi: () => ({ invoke: async () => ({}) }),
      });
    });
    await new Promise<void>((resolve) => nodeServer.listen(0, "127.0.0.1", resolve));
    const address = nodeServer.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");
    cleanups.push(async () => {
      await new Promise<void>((resolve) => nodeServer.close(() => resolve()));
    });

    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://blocked.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    expect(response.status).toBe(403);
    expect(resolveContext).not.toHaveBeenCalled();
  });
});
