import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { IMemoryStore, L0Record } from "../core/store/types.js";
import { VectorStore } from "../core/store/sqlite/memory-store.js";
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
  it("batches only fresh full-length IDs and preserves stable caller IDs", async () => {
    const batch = vi.fn(async (rows: L0Record[]) => rows.length);
    const single = vi.fn(() => ({ status: "duplicate" as const }));
    const deps = makeDeps({ insertL0Batch: batch, insertL0IfAbsent: single } as unknown as IMemoryStore);
    const auth = { apiKey: "test-only", serviceId: "default" };
    const msg = { role: "user", content: "test" };
    const first = await handleConversationAdd({ messages: [msg, msg] }, auth, "fresh", deps);
    expect(first.code).toBe(0);
    const ids = batch.mock.calls[0][0].map(row => row.id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^msg-[a-f0-9]{32}$/);
    const retry = await handleConversationAdd({ messages: [{ ...msg, id: "fixed" }] }, auth, "retry", deps);
    expect(retry.data).toMatchObject({ accepted_ids: ["fixed"] });
    expect(single).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  it("yields to I/O between ordered synchronous SQLite writes", async () => {
    const contents = Array.from({ length: 32 }, (_, index) => `message-${index}`);
    const written: string[] = [];
    let ioTurnReached = false;

    setImmediate(() => {
      ioTurnReached = true;
    });

    const store = {
      supportsDeferredEmbedding: true,
      insertL0IfAbsent(record: L0Record) {
        if (written.length === 1) {
          expect(ioTurnReached).toBe(true);
        }
        written.push(record.messageText);
        return { status: "inserted" as const };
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
      insertL0IfAbsent(record: L0Record) {
        expect(writeSeenThisTurn).toBe(false);
        writeSeenThisTurn = true;
        setImmediate(() => {
          writeSeenThisTurn = false;
        });
        written.push(record.messageText);
        return { status: "inserted" as const };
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
      insertL0IfAbsent(record: L0Record) {
        written.push(record.messageText);
        return { status: written.length !== 2 ? "inserted" as const : "failed" as const };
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
    expect(notifyPipeline).toHaveBeenCalledTimes(1);
    expect(notifyPipeline).toHaveBeenCalledWith(
      "default",
      "session-write-failure",
      1,
      "team-test",
      "agent-test",
      [expect.stringMatching(/^msg-/)],
    );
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
      async insertL0IfAbsent() {
        observed.push(ioTurnReached);
        return { status: "inserted" as const };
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

  it("treats a stable message id retry as one SQLite row and forwards stable notification ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-l0-idempotency-"));
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();
    const notifyPipeline = vi.fn(async () => undefined);
    const deps = makeDeps(store);
    deps.notifyPipeline = notifyPipeline;
    const body = {
      session_id: "session-idempotent",
      messages: [
        {
          id: "msg-retry_stable.01",
          role: "user",
          content: "persist this message once",
        },
      ],
    };

    try {
      const first = await handleConversationAdd(
        body,
        { apiKey: "test-only", serviceId: "default" },
        "req-l0-idempotent-1",
        deps,
      );
      const retry = await handleConversationAdd(
        body,
        { apiKey: "test-only", serviceId: "default" },
        "req-l0-idempotent-2",
        deps,
      );

      expect(first.code).toBe(0);
      expect(retry.code).toBe(0);
      expect((first.data as { accepted_ids: string[] }).accepted_ids).toEqual(["msg-retry_stable.01"]);
      expect((retry.data as { accepted_ids: string[] }).accepted_ids).toEqual(["msg-retry_stable.01"]);
      expect(store.countL0()).toBe(1);
      expect(notifyPipeline).toHaveBeenCalledTimes(2);
      expect(notifyPipeline).toHaveBeenNthCalledWith(
        1,
        "default",
        "session-idempotent",
        1,
        "team-test",
        "agent-test",
        ["msg-retry_stable.01"],
      );
      expect(notifyPipeline).toHaveBeenNthCalledWith(
        2,
        "default",
        "session-idempotent",
        1,
        "team-test",
        "agent-test",
        ["msg-retry_stable.01"],
      );

      const conflictingReuse = await handleConversationAdd(
        {
          session_id: "session-idempotent",
          messages: [
            {
              id: "msg-retry_stable.01",
              role: "user",
              content: "different immutable content",
            },
          ],
        },
        { apiKey: "test-only", serviceId: "default" },
        "req-l0-idempotent-conflict",
        deps,
      );
      expect(conflictingReuse.code).toBe(409);
      expect(store.countL0()).toBe(1);
      expect(store.queryL0ForL1("session-idempotent", undefined, 10)[0]?.message_text)
        .toBe("persist this message once");
      expect(notifyPipeline).toHaveBeenCalledTimes(2);

      const invalidId = await handleConversationAdd(
        {
          session_id: "session-idempotent",
          messages: [{ id: "invalid/id", role: "user", content: "must be rejected" }],
        },
        { apiKey: "test-only", serviceId: "default" },
        "req-l0-invalid-id",
        deps,
      );
      expect(invalidId.code).toBe(400);
      expect(store.countL0()).toBe(1);
      expect(notifyPipeline).toHaveBeenCalledTimes(2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("repairs a failed pipeline notification by replaying the same stable L0 id", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-l0-notify-repair-"));
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();
    const notifyPipeline = vi.fn()
      .mockRejectedValueOnce(new Error("simulated durable-state outage"))
      .mockResolvedValue(undefined);
    const deps = makeDeps(store);
    deps.notifyPipeline = notifyPipeline;
    const body = {
      session_id: "session-notify-repair",
      messages: [{ id: "msg-notify-repair.01", role: "user", content: "repair notification" }],
    };

    try {
      const first = await handleConversationAdd(
        body,
        { apiKey: "test-only", serviceId: "default" },
        "req-notify-repair-1",
        deps,
      );
      const retry = await handleConversationAdd(
        body,
        { apiKey: "test-only", serviceId: "default" },
        "req-notify-repair-2",
        deps,
      );

      expect(first.code).toBe(503);
      expect(first.data).toMatchObject({ retryable: true });
      expect(retry.code).toBe(0);
      expect(store.countL0()).toBe(1);
      expect(notifyPipeline).toHaveBeenCalledTimes(2);
      expect(notifyPipeline).toHaveBeenLastCalledWith(
        "default",
        "session-notify-repair",
        1,
        "team-test",
        "agent-test",
        ["msg-notify-repair.01"],
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
