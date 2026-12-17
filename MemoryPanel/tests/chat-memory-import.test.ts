import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import { InstanceRegistry } from "../src/panel/config/instance-registry.js";
import { registerChatMemoryRoutes } from "../src/panel/http/routes/chat-memory.js";
import type { PanelDeps } from "../src/panel/panel-deps.js";

describe("chat-memory import", () => {
  it("preserves a stable message id when forwarding to Core", async () => {
    const postEnvelope = vi.fn(async () => ({
      code: 0,
      message: "ok",
      request_id: "core-request",
      data: { accepted_ids: ["msg-import_stable.01"] },
    }));
    const invoke = vi.fn(async (action: string) => {
      if (action === "auth/verify") {
        return {
          code: 0,
          message: "ok",
          request_id: "auth-request",
          data: { valid: true, user: { user_id: "user-test" } },
        };
      }
      if (action === "agent/get") {
        return {
          code: 0,
          message: "ok",
          request_id: "agent-request",
          data: {
            agent_id: "agent-test",
            team_id: "team-test",
            owner_user_id: "user-test",
            name: "Test Agent",
          },
        };
      }
      throw new Error(`unexpected meta action: ${action}`);
    });
    const deps = {
      instanceRegistry: new InstanceRegistry([
        {
          instance_id: "instance-test",
          name: "Test",
          gateway_endpoint: "http://127.0.0.1:18420",
          api_key: "test-only",
        },
      ]),
      userIdResolver: { warm: vi.fn() },
      kernelHttp: { postEnvelope },
      metaKernel: { invoke },
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      },
    } as unknown as PanelDeps;
    const app = new Hono();
    registerChatMemoryRoutes(app, deps);

    const response = await app.request("/chat-memory/import", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tdai-service-id": "instance-test",
        "x-tdai-user-key": "user-key-test",
      },
      body: JSON.stringify({
        team_id: "team-test",
        agent_id: "agent-test",
        session_id: "session-test",
        messages: [
          {
            id: "msg-import_stable.01",
            role: "user",
            content: "import once",
            ts: "2026-09-01T14:35:00.000Z",
          },
        ],
      }),
    });

    expect(response.status).toBe(200);
    expect(postEnvelope).toHaveBeenCalledTimes(1);
    expect(postEnvelope.mock.calls[0]?.[0]).toBe("/v3/conversation/add");
    expect(postEnvelope.mock.calls[0]?.[1]).toMatchObject({
      team_id: "team-test",
      user_id: "user-test",
      agent_id: "agent-test",
      session_id: "session-test",
      messages: [
        {
          id: "msg-import_stable.01",
          role: "user",
          content: "import once",
          timestamp: "2026-09-01T14:35:00.000Z",
        },
      ],
    });
  });
});
