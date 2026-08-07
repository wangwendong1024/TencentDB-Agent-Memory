import http from "node:http";
import { describe, expect, it } from "vitest";
import { AgentMemoryCoreClient } from "./core-client.js";

describe("AgentMemoryCoreClient", () => {
  it("overwrites caller-supplied isolation IDs with the authenticated context", async () => {
    let receivedBody: Record<string, unknown> = {};
    let receivedAuthorization = "";
    const server = http.createServer((req, res) => {
      receivedAuthorization = String(req.headers.authorization ?? "");
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 0, message: "ok", data: { accepted: true } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind a TCP port");

    try {
      const client = new AgentMemoryCoreClient(
        `http://127.0.0.1:${address.port}`,
        "gateway-key",
        {
          serviceId: "default",
          teamId: "team-bound",
          agentId: "agent-bound",
          userId: "user-bound",
          taskId: "task-bound",
        },
      );

      await client.invoke("/v3/core/read", {
        team_id: "team-forged",
        agent_id: "agent-forged",
        user_id: "user-forged",
        task_id: "task-forged",
      });

      expect(receivedAuthorization).toBe("Bearer gateway-key");
      expect(receivedBody).toMatchObject({
        team_id: "team-bound",
        agent_id: "agent-bound",
        user_id: "user-bound",
        task_id: "task-bound",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
