import type http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createAgentMemoryMcpServer } from "./server.js";
import { McpAccessError, type AgentMemoryMcpHandlerOptions } from "./types.js";

function sendJsonRpcError(
  res: http.ServerResponse,
  statusCode: number,
  message: string,
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  }));
}

function applyMcpCors(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  allowedOrigins: string[],
): boolean {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
  if (!origin) return true;
  if (!allowedOrigins.includes("*") && !allowedOrigins.includes(origin)) return false;

  res.setHeader("Access-Control-Allow-Origin", allowedOrigins.includes("*") ? "*" : origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    [
      "Authorization",
      "Content-Type",
      "Mcp-Protocol-Version",
      "Mcp-Session-Id",
      "x-tdai-service-id",
      "x-tdai-team-id",
      "x-tdai-agent-id",
      "x-tdai-session-id",
      "x-tdai-task-id",
    ].join(", "),
  );
  return true;
}

export async function handleAgentMemoryMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: AgentMemoryMcpHandlerOptions,
): Promise<void> {
  if (!applyMcpCors(req, res, options.allowedOrigins)) {
    sendJsonRpcError(res, 403, "Origin is not allowed for this MCP endpoint");
    return;
  }

  const method = req.method?.toUpperCase() ?? "GET";
  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    sendJsonRpcError(res, 405, "Method not allowed");
    return;
  }

  try {
    const context = await options.resolveContext(req);
    const server = createAgentMemoryMcpServer(
      context,
      options.createCoreApi(context),
      options.maxResultChars,
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    await server.connect(transport);

    res.once("close", () => {
      void transport.close();
      void server.close();
    });
    await transport.handleRequest(req, res);
  } catch (error) {
    if (error instanceof McpAccessError) {
      sendJsonRpcError(res, error.statusCode, error.message);
      return;
    }
    options.logger.error(
      `[mcp] request failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
    );
    sendJsonRpcError(res, 500, "Internal MCP server error");
  }
}
