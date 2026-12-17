import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../conversation/l0-recorder.js";
import { evaluateBackfillEvidence } from "./l1-backfill-evidence-gate.js";
import type { ExtractedMemory } from "./l1-writer.js";

function memory(content: string, sourceIds = ["s1"], type: ExtractedMemory["type"] = "episodic"): ExtractedMemory {
  return { content, type, priority: 90, source_message_ids: sourceIds, metadata: {}, scene_name: "test" };
}

function source(content: string, role: ConversationMessage["role"] = "assistant"): ConversationMessage {
  return { id: "s1", role, content, timestamp: 1 };
}

describe("historical L1 backfill evidence gate", () => {
  it("accepts a directly evidenced verified result", () => {
    expect(evaluateBackfillEvidence(
      memory("模型基线验证通过，显存占用稳定在16714 MiB。"),
      [source("模型基线验证通过，显存占用稳定在 16714 MiB。")],
    ).accepted).toBe(true);
  });

  it("rejects turning an in-progress statement into a completed result", () => {
    expect(evaluateBackfillEvidence(
      memory("三项语义验收已经全部通过。"),
      [source("三项语义测试正在实际生成，我会等待完整结果。")],
    ).reason).toBe("completion-claim-without-completion-evidence");
  });

  it("rejects a critical address that is absent from the sources", () => {
    expect(evaluateBackfillEvidence(
      memory("服务已部署到 http://192.168.22.66:8080/v1。"),
      [source("服务已部署并通过验证。")],
    ).reason).toBe("critical-token-not-in-source");
  });

  it("rejects user attribution based only on assistant recommendations", () => {
    expect(evaluateBackfillEvidence(
      memory("用户要求后续必须执行三层测试。", ["s1"], "instruction"),
      [source("建议后续执行三层测试。")],
    ).reason).toBe("user-attribution-without-user-source");
  });
});
