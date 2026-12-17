import type { ConversationMessage } from "../conversation/l0-recorder.js";
import type { ExtractedMemory } from "./l1-writer.js";

export interface BackfillEvidenceDecision {
  accepted: boolean;
  reason: string;
}

const COMPLETED_CLAIM = /(?:已|已经|均已|最终|完成|成功|通过|实现|部署|创建|返回|健康|验收)/u;
const VERIFIED_SOURCE = /(?:已完成|完成.*验证|验证.*通过|已通过|成功|最终复验通过|均已|返回.{0,12}(?:200|正常)|健康.{0,12}(?:200|正常)|确认版本|全部通过|\d+\s*\/\s*\d+\s*(?:通过|精确通过))/u;
const PENDING_SOURCE = /(?:正在|接下来|随后|准备|计划|预计|将会|会|将|需要|要先|待|不能直接|请明确回复)/u;
const USER_ATTRIBUTION = /(?:用户|项目主).{0,10}(?:要求|指定|确认|决定|偏好)/u;

function normalized(value: string): string {
  return value.toLowerCase().replace(/[\s`*_~，。；：！？、（）()[\]{}<>"'“”‘’|\\/-]+/gu, "");
}

function trigrams(value: string): Set<string> {
  const clean = normalized(value);
  const out = new Set<string>();
  for (let index = 0; index + 3 <= clean.length; index++) out.add(clean.slice(index, index + 3));
  return out;
}

function evidenceCoverage(claim: string, evidence: string): number {
  const claimParts = trigrams(claim);
  if (claimParts.size === 0) return 0;
  const evidenceParts = trigrams(evidence);
  let covered = 0;
  for (const part of claimParts) if (evidenceParts.has(part)) covered++;
  return covered / claimParts.size;
}

function criticalTokens(value: string): string[] {
  return Array.from(new Set(value.match(/(?:https?:\/\/[^\s`，。]+|\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|\b[a-f0-9]{8,64}\b|\b[A-Za-z][A-Za-z0-9_.-]{4,}\b|\b\d+(?:\.\d+)?\s*(?:MiB|GiB|token\/s|秒|分钟|%))/giu) ?? []));
}

/** Conservative, deterministic gate used only for historical backfill. */
export function evaluateBackfillEvidence(
  memory: ExtractedMemory,
  messages: ConversationMessage[],
): BackfillEvidenceDecision {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const sources = memory.source_message_ids.map((id) => byId.get(id)).filter((value): value is ConversationMessage => Boolean(value));
  if (sources.length !== memory.source_message_ids.length || sources.length === 0) {
    return { accepted: false, reason: "missing-source-message" };
  }
  const evidence = sources.map((source) => source.content).join("\n");
  if (USER_ATTRIBUTION.test(memory.content) && !sources.some((source) => source.role === "user")) {
    return { accepted: false, reason: "user-attribution-without-user-source" };
  }
  if (COMPLETED_CLAIM.test(memory.content) && PENDING_SOURCE.test(evidence) && !VERIFIED_SOURCE.test(evidence)) {
    return { accepted: false, reason: "completion-claim-without-completion-evidence" };
  }
  const evidenceLower = evidence.toLowerCase();
  for (const token of criticalTokens(memory.content)) {
    if (!evidenceLower.includes(token.toLowerCase())) {
      return { accepted: false, reason: "critical-token-not-in-source" };
    }
  }
  if (evidenceCoverage(memory.content, evidence) < 0.42) {
    return { accepted: false, reason: "insufficient-lexical-evidence" };
  }
  return { accepted: true, reason: "accepted" };
}
