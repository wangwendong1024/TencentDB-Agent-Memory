import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VectorStore } from "./sqlite/memory-store.js";
import type { L0Record } from "./types.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

function makeRecord(
  id: string,
  content: string,
  recordedAt: string,
  timestamp: number,
  agentId = "agent-a",
): L0Record {
  return {
    id,
    sessionKey: "core-session",
    sessionId: "session-1",
    teamId: "team-1",
    userId: "user-1",
    agentId,
    taskId: "",
    role: "assistant",
    messageText: content,
    recordedAt,
    timestamp,
  };
}

describe("SQLite L0 extraction exact-event deduplication", () => {
  it("keeps the first exact event and suppresses later retry rows across the L1 cursor", () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-l0-dedup-"));
    cleanupPaths.push(dir);
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();

    const originalTs = Date.parse("2026-09-01T14:53:00.000Z");
    expect(store.upsertL0(makeRecord("msg-original", "same event", "2026-09-01T14:53:01.000Z", originalTs), undefined)).toBe(true);
    expect(store.upsertL0(makeRecord("msg-retry-1", "same event", "2026-09-01T15:00:00.000Z", originalTs), undefined)).toBe(true);
    expect(store.upsertL0(makeRecord("msg-retry-2", "same event", "2026-09-01T16:00:00.000Z", originalTs), undefined)).toBe(true);
    expect(store.upsertL0(makeRecord("msg-unique", "new event", "2026-09-01T16:01:00.000Z", originalTs + 1), undefined)).toBe(true);

    const all = store.queryL0GroupedBySessionId("core-session", undefined, 20)
      .flatMap((group) => group.messages);
    expect(all.map((message) => message.id)).toEqual(["msg-original", "msg-unique"]);

    const afterOriginal = store.queryL0GroupedBySessionId(
      "core-session",
      Date.parse("2026-09-01T14:59:00.000Z"),
      20,
    ).flatMap((group) => group.messages);
    expect(afterOriginal.map((message) => message.id)).toEqual(["msg-unique"]);

    store.close();
  });

  it("does not collapse different original timestamps or isolation scopes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-l0-dedup-scope-"));
    cleanupPaths.push(dir);
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();

    const ts = Date.parse("2026-09-01T14:53:00.000Z");
    store.upsertL0(makeRecord("msg-a", "same text", "2026-09-01T14:53:01.000Z", ts), undefined);
    store.upsertL0(makeRecord("msg-b", "same text", "2026-09-01T14:53:02.000Z", ts + 1), undefined);
    store.upsertL0(makeRecord("msg-c", "same text", "2026-09-01T14:53:03.000Z", ts, "agent-b"), undefined);

    const ids = store.queryL0GroupedBySessionId("core-session", undefined, 20)
      .flatMap((group) => group.messages)
      .map((message) => message.id)
      .sort();
    expect(ids).toEqual(["msg-a", "msg-b", "msg-c"]);

    store.close();
  });

  it("keeps same-text legacy rows distinct when their original timestamp is non-positive", () => {
    const dir = mkdtempSync(join(tmpdir(), "tdai-l0-dedup-missing-ts-"));
    cleanupPaths.push(dir);
    const store = new VectorStore(join(dir, "vectors.db"), 0);
    store.init();

    store.upsertL0(makeRecord("msg-zero-a", "same legacy text", "2026-09-01T14:53:01.000Z", 0), undefined);
    store.upsertL0(makeRecord("msg-zero-b", "same legacy text", "2026-09-01T14:53:02.000Z", 0), undefined);
    store.upsertL0(makeRecord("msg-negative", "same legacy text", "2026-09-01T14:53:03.000Z", -1), undefined);

    const all = store.queryL0GroupedBySessionId("core-session", undefined, 20)
      .flatMap((group) => group.messages);
    expect(all.map((message) => message.id)).toEqual(["msg-zero-a", "msg-zero-b", "msg-negative"]);

    const afterFirst = store.queryL0GroupedBySessionId(
      "core-session",
      Date.parse("2026-09-01T14:53:01.500Z"),
      20,
    ).flatMap((group) => group.messages);
    expect(afterFirst.map((message) => message.id)).toEqual(["msg-zero-b", "msg-negative"]);

    store.close();
  });
});
