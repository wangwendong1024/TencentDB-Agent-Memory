import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../config.js";
import type { IMemoryStore } from "../core/store/types.js";
import { CheckpointManager } from "./checkpoint.js";
import { createL1Runner, L1_BATCH_QUERY } from "./pipeline-factory.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("createL1Runner failure safety", () => {
  it("keeps the cursor unchanged when LLM extraction times out", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l1-runner-failure-"));
    tempDirs.push(dataDir);
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const sessionKey = "cursor-must-not-advance";
    const initialCursor = 123;
    const checkpoint = new CheckpointManager(dataDir, logger);
    await checkpoint.markL1ExtractionComplete(sessionKey, 0, initialCursor);

    const queryL0GroupedBySessionId = vi.fn(async () => [{
      sessionId: "session-timeout",
      teamId: "team-timeout",
      userId: "user-timeout",
      agentId: "agent-timeout",
      messages: [{
        id: "message-timeout",
        role: "user",
        content: "请永久保留这条经过确认的工程决策，并在提取失败时安全重试。",
        timestamp: 456,
        recordedAtMs: 456,
      }],
    }]);
    const vectorStore = {
      isDegraded: () => false,
      queryL0GroupedBySessionId,
    } as unknown as IMemoryStore;
    const timeoutError = new Error("standalone LLM timed out after 180000 ms");
    const llmRunner = {
      run: vi.fn(async () => { throw timeoutError; }),
    };
    const runL1 = createL1Runner({
      pluginDataDir: dataDir,
      cfg: parseConfig({}),
      openclawConfig: {},
      vectorStore,
      embeddingService: undefined,
      logger,
      llmRunner,
    });

    await expect(runL1({ sessionKey })).rejects.toBe(timeoutError);

    const saved = await checkpoint.read();
    expect(checkpoint.getRunnerState(saved, sessionKey).last_l1_cursor).toBe(initialCursor);
    expect(queryL0GroupedBySessionId).toHaveBeenCalledWith(
      sessionKey,
      initialCursor,
      L1_BATCH_QUERY,
    );
    expect(llmRunner.run).toHaveBeenCalledTimes(1);
    expect(llmRunner.run).toHaveBeenCalledWith(expect.objectContaining({
      timeoutMs: 120_000,
    }));
  });
});
