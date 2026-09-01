import { describe, expect, it, vi } from "vitest";
import type { IMemoryStore, L0Record } from "../core/store/types.js";
import {
  handleConversationAdd,
  type V2RouterDeps,
} from "./v2-router.js";

function makeDeps(store: IMemoryStore): V2RouterDeps {
  return {
    getStore: () => store,
    getEmbedding: () => undefined,
    getStorage: () => undefined,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    deployMode: "service",
    isolationConfig: {
      enforce: true,
      legacyCompatMode: false,
      legacyPlaceholder: "",
    },
    requestIsolation: {
      teamId: "team-test",
      userId: "user-test",
      agentId: "agent-test",
      sessionId: "session-test",
    },
  };
}

describe("conversation/add SQLite event-loop fairness", () => {
  it("yields to I/O between ordered synchronous SQLite writes", async () => {
    const contents = Array.from({ length: 32 }, (_, index) => `message-${index}`);
    const written: string[] = [];
    let ioTurnReached = false;

    setImmediate(() => {
      ioTurnReached = true;
    });

    const store = {
      supportsDeferredEmbedding: true,
      upsertL0(record: L0Record) {
        if (written.length === 1) {
          expect(ioTurnReached).toBe(true);
        }
        written.push(record.messageText);
        return true;
      },
    } as unknown as IMemoryStore;

    const result = await handleConversationAdd(
      {
        session_id: "session-test",
        messages: contents.map((content, index) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          content,
        })),
      },
      { apiKey: "test-only", serviceId: "default" },
      "req-l0-yield",
      makeDeps(store),
    );

    expect(result.code).toBe(0);
    expect(written).toEqual(contents);
    expect(result.data).toMatchObject({ total_count: contents.length });
    expect((result.data as { accepted_ids: string[] }).accepted_ids).toHaveLength(contents.length);
  });

  it("serializes concurrent SQLite requests across I/O turns", async () => {
    const written: string[] = [];
    let writeSeenThisTurn = false;
    const store = {
      supportsDeferredEmbedding: true,
      upsertL0(record: L0Record) {
        expect(writeSeenThisTurn).toBe(false);
        writeSeenThisTurn = true;
        setImmediate(() => {
          writeSeenThisTurn = false;
        });
        written.push(record.messageText);
        return true;
      },
    } as unknown as IMemoryStore;

    const aMessages = Array.from({ length: 8 }, (_, index) => `a-${index}`);
    const bMessages = Array.from({ length: 8 }, (_, index) => `b-${index}`);
    const [aResult, bResult] = await Promise.all([
      handleConversationAdd(
        {
          session_id: "session-a",
          messages: aMessages.map((content) => ({ role: "user", content })),
        },
        { apiKey: "test-only", serviceId: "default" },
        "req-l0-a",
        makeDeps(store),
      ),
      handleConversationAdd(
        {
          session_id: "session-b",
          messages: bMessages.map((content) => ({ role: "assistant", content })),
        },
        { apiKey: "test-only", serviceId: "default" },
        "req-l0-b",
        makeDeps(store),
      ),
    ]);

    expect(aResult.code).toBe(0);
    expect(bResult.code).toBe(0);
    expect(written.filter((content) => content.startsWith("a-"))).toEqual(aMessages);
    expect(written.filter((content) => content.startsWith("b-"))).toEqual(bMessages);
  });

  it("returns retryable 503 and stops the batch when SQLite reports a failed write", async () => {
    const written: string[] = [];
    const notifyPipeline = vi.fn();
    const appendFile = vi.fn();
    const reportMemoryAdded = vi.fn(async () => undefined);
    const store = {
      supportsDeferredEmbedding: true,
      upsertL0(record: L0Record) {
        written.push(record.messageText);
        return written.length !== 2;
      },
    } as unknown as IMemoryStore;
    const deps = makeDeps(store);
    deps.notifyPipeline = notifyPipeline;
    deps.deployMode = "standalone";
    deps.getStorage = () => ({ appendFile }) as never;
    deps.quotaManager = {
      checkMemoryQuota: vi.fn(async () => ({ allowed: true, current: 0, limit: 100 })),
      reportMemoryAdded,
    } as never;

    const result = await handleConversationAdd(
      {
        session_id: "session-write-failure",
        messages: [
          { role: "user", content: "persisted" },
          { role: "assistant", content: "failed" },
          { role: "user", content: "must-not-run" },
        ],
      },
      { apiKey: "test-only", serviceId: "default" },
      "req-l0-write-failure",
      deps,
    );

    expect(result.code).toBe(503);
    expect(result.message).toContain("retry");
    expect(result.data).toMatchObject({
      retryable: true,
      accepted_count: 1,
      failed_index: 1,
      total_count: 1,
    });
    expect((result.data as { accepted_ids: string[] }).accepted_ids).toHaveLength(1);
    expect(written).toEqual(["persisted", "failed"]);
    expect(notifyPipeline).not.toHaveBeenCalled();
    expect(appendFile).not.toHaveBeenCalled();
    expect(reportMemoryAdded).not.toHaveBeenCalled();
  });

  it("does not add a forced macrotask for asynchronous remote stores", async () => {
    let ioTurnReached = false;
    setImmediate(() => {
      ioTurnReached = true;
    });

    const observed: boolean[] = [];
    const store = {
      supportsDeferredEmbedding: false,
      async upsertL0() {
        observed.push(ioTurnReached);
        return true;
      },
    } as unknown as IMemoryStore;

    const result = await handleConversationAdd(
      {
        session_id: "session-remote",
        messages: [
          { role: "user", content: "one" },
          { role: "assistant", content: "two" },
        ],
      },
      { apiKey: "test-only", serviceId: "default" },
      "req-l0-remote",
      makeDeps(store),
    );

    expect(result.code).toBe(0);
    expect(observed).toEqual([false, false]);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });
});
