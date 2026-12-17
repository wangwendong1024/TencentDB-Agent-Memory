import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractL1Memories } from "./l1-extractor.js";
import type { ConversationMessage } from "../conversation/l0-recorder.js";
import {
  evaluateL1MemoryCandidate,
  isLowValueProcessMemory,
  isToolProcessEnvelope,
} from "./l1-quality-gate.js";
import type { MemoryType } from "./l1-writer.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function runExtraction(
  memories: Array<Record<string, unknown>>,
  messages: ConversationMessage[] = [{ id: "new-1", role: "user", content: "请检查系统并只记录有验证证据的持久结论。", timestamp: Date.now() }],
) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l1-quality-"));
  tempDirs.push(baseDir);
  return extractL1Memories({
    messages,
    sessionKey: "quality-test",
    sessionId: "quality-test",
    baseDir,
    config: {},
    options: {
      enableDedup: false,
      llmRunner: {
        run: async () => JSON.stringify([{
          scene_name: "团队在验证 L1 长期记忆质量门",
          message_ids: ["new-1"],
          memories,
        }]),
      },
    },
  });
}

function decision(type: MemoryType, priority: number, sourceMessageIds: unknown = ["new-1"]) {
  return evaluateL1MemoryCandidate({
    content: "用户确认修复已通过端到端测试，并记录了可复用的验证结论。",
    type,
    priority,
    sourceMessageIds,
    allowedSourceMessageIds: new Set(["new-1"]),
  });
}

describe("L1 deterministic quality gate", () => {
  it("propagates an LLM timeout instead of converting it to an empty success", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l1-timeout-"));
    tempDirs.push(baseDir);
    const timeoutError = new Error("standalone LLM timed out after 180000 ms");

    const extraction = extractL1Memories({
      messages: [{
        id: "timeout-message",
        role: "user",
        content: "请永久保留这条经过确认的工程决策，并在提取失败时安全重试。",
        timestamp: Date.now(),
      }],
      sessionKey: "timeout-test",
      sessionId: "timeout-test",
      baseDir,
      config: {},
      options: {
        enableDedup: false,
        llmRunner: { run: async () => { throw timeoutError; } },
      },
    });

    await expect(extraction).rejects.toBe(timeoutError);
  });

  it("uses a caller-provided stable record ID for restart-safe backfill", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "tdai-l1-stable-id-"));
    tempDirs.push(baseDir);
    const result = await extractL1Memories({
      messages: [{ id: "source-1", role: "user", content: "永久保留已经验证通过的历史回填结论。", timestamp: Date.now() }],
      sessionKey: "stable-id-test",
      baseDir,
      config: {},
      options: {
        enableDedup: false,
        recordIdFactory: (_memory, index) => `mem_backfill_fixed_${index}`,
        llmRunner: { run: async () => JSON.stringify([{
          scene_name: "历史回填",
          message_ids: ["source-1"],
          memories: [{
            content: "历史 L0 回填经过质量门验证并可断点续跑。",
            type: "episodic",
            priority: 90,
            source_message_ids: ["source-1"],
            metadata: {},
          }],
        }]) },
      },
    });

    expect(result.records[0]?.id).toBe("mem_backfill_fixed_0");
  });

  it("recognizes Codex tool-process envelopes before the LLM call", () => {
    expect(isToolProcessEnvelope([
      "source_session: codex-hook-example",
      "[Codex 工具过程]",
      "tool_name: exec_command",
      "tool_use_id: call-1",
      "input: scan files",
      "response: done",
    ].join("\n"))).toBe(true);
  });

  it("keeps a verified durable result from a tool envelope", async () => {
    const result = await runExtraction([{
      content: "端到端回归确认修复后接口返回 200，12 个测试用例全部通过。",
      type: "episodic",
      priority: 90,
      source_message_ids: ["new-1"],
      metadata: {},
    }], [{
      id: "new-1",
      role: "assistant",
      timestamp: Date.now(),
      content: [
        "[Codex 工具过程]",
        "tool_name: exec_command",
        "tool_use_id: call-1",
        "input: run regression tests",
        "response: HTTP 200; 12 tests passed",
      ].join("\n"),
    }]);

    expect(result.storedCount).toBe(1);
    expect(result.records[0]?.content).toContain("12 个测试用例全部通过");
  });

  it("rejects current low-value action-log paraphrases but keeps verified outcomes", () => {
    const rejected = [
      "The user (AI) is performing an action to open a specific file in the AiProject workspace",
      "The user (AI) is executing a Bash command to analyze the file structure and test coverage",
      "The user (AI) is checking for the existence of files and their content in the AiProject workspace",
      "The user (AI) is analyzing the code structure and identifying key components in the codebase",
      "User (dreamlist) is managing a complex codebase with multiple modules in the AiProject workspace",
      "User (dreamlist) is working on a backend project with Spring Boot and PostgreSQL in the AiProject workspace",
      "User (dreamlist) has a Java project with multiple source files in the AiProject workspace",
      "用户正在扫描代码目录并分析依赖内容",
    ];
    for (const content of rejected) expect(isLowValueProcessMemory(content)).toBe(true);
    expect(isLowValueProcessMemory("端到端测试确认修复后接口返回 200，回归用例全部通过。"))
      .toBe(false);
  });

  it.each([
    ["persona", 49, false],
    ["persona", 50, true],
    ["episodic", 59, false],
    ["episodic", 60, true],
    ["instruction", 69, false],
    ["instruction", 70, true],
    ["instruction", -1, true],
    ["work_fact", 69, false],
    ["work_fact", 70, true],
  ] as const)("enforces %s priority boundary %s", (type, priority, accepted) => {
    expect(decision(type, priority).accepted).toBe(accepted);
  });

  it("rejects invalid provenance, priority and sensitive content", () => {
    expect(decision("episodic", 80, []).accepted).toBe(false);
    expect(decision("episodic", 80, ["background-1"]).accepted).toBe(false);
    expect(evaluateL1MemoryCandidate({
      content: "A durable result",
      type: null,
      priority: 80,
      sourceMessageIds: ["new-1"],
      allowedSourceMessageIds: new Set(["new-1"]),
    }).accepted).toBe(false);
    expect(evaluateL1MemoryCandidate({
      content: "The credential is sk-exampleSensitiveValue123456",
      type: "episodic",
      priority: 80,
      sourceMessageIds: ["new-1"],
      allowedSourceMessageIds: new Set(["new-1"]),
    }).accepted).toBe(false);
  });

  it("blocks bad LLM candidates before persistence and keeps a verified result", async () => {
    const result = await runExtraction([
      {
        content: "The user (AI) is executing a Bash command to analyze the file structure and test coverage",
        type: "episodic",
        priority: 90,
        source_message_ids: ["new-1"],
        metadata: {},
      },
      {
        content: "用户确认质量门回归测试全部通过，工具过程误收数为 0。",
        type: "episodic",
        priority: 90,
        source_message_ids: ["new-1"],
        metadata: {},
      },
      {
        content: "缺失来源的伪造结论",
        type: "episodic",
        priority: 90,
        source_message_ids: ["background-1"],
        metadata: {},
      },
    ]);

    expect(result.extractedCount).toBe(1);
    expect(result.storedCount).toBe(1);
    expect(result.records[0]?.content).toContain("工具过程误收数为 0");
  });
});
