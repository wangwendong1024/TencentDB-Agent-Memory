import type { AgentMemoryCoreApi, AgentMemoryMcpContext } from "./types.js";

interface GatewayEnvelope {
  code?: number;
  message?: string;
  data?: unknown;
}

export class AgentMemoryCoreClient implements AgentMemoryCoreApi {
  constructor(
    private readonly baseUrl: string,
    private readonly gatewayApiKey: string | undefined,
    private readonly context: AgentMemoryMcpContext,
    private readonly timeoutMs = 30_000,
  ) {}

  async invoke(pathname: string, body: Record<string, unknown>): Promise<unknown> {
    if (!pathname.startsWith("/v3/")) {
      throw new Error("MCP Core client only permits /v3 routes");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(new URL(pathname, this.baseUrl), {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.gatewayApiKey || "mcp-internal-call"}`,
          "Content-Type": "application/json",
          "x-tdai-service-id": this.context.serviceId,
        },
        body: JSON.stringify({
          ...body,
          team_id: this.context.teamId,
          agent_id: this.context.agentId,
          user_id: this.context.userId,
          ...(this.context.taskId ? { task_id: this.context.taskId } : {}),
        }),
        signal: controller.signal,
      });

      const envelope = await response.json().catch(() => null) as GatewayEnvelope | null;
      if (!response.ok || envelope?.code !== 0) {
        const detail = envelope?.message?.trim() || `HTTP ${response.status}`;
        throw new Error(`Memory Core ${pathname} failed: ${detail}`);
      }
      return envelope.data ?? {};
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`Memory Core ${pathname} timed out after ${this.timeoutMs} ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
