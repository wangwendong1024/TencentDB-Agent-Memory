import type { MemoryType } from "./l1-writer.js";

export type L1QualityRejectReason =
  | "missing-content"
  | "sensitive-content"
  | "low-value-process"
  | "generic-persona"
  | "invalid-type"
  | "invalid-priority"
  | "below-priority-threshold"
  | "missing-source-message-ids"
  | "source-message-id-outside-batch";

export type L1QualityDecision =
  | { accepted: true }
  | { accepted: false; reason: L1QualityRejectReason };

const MIN_PRIORITY: Record<MemoryType, number> = {
  persona: 50,
  episodic: 60,
  instruction: 70,
  work_fact: 70,
  work_task: 70,
  work_method: 70,
  work_artifact: 70,
};

const TOOL_PROCESS_ENVELOPE_PATTERNS: RegExp[] = [
  /(?:^|\n)\s*\[Codex\s*工具过程\]\s*(?:\n|$)/i,
  /(?:^|\n)\s*tool_name\s*:/i,
  /(?:^|\n)\s*tool_(?:use_)?id\s*:/i,
  /(?:^|\n)\s*(?:tool_)?input\s*:[\s\S]*(?:^|\n)\s*(?:tool_)?response\s*:/im,
];

const LOW_VALUE_PROCESS_PATTERNS: RegExp[] = [
  /\b(?:is|was|are|were)\s+(?:currently\s+)?(?:performing|executing|running|checking|analyzing|reviewing|opening|scanning|listing|reading)\b[\s\S]{0,160}\b(?:file|files|directory|directories|codebase|command|tool|contents?|structure|dependencies|test coverage)\b/i,
  /\b(?:the\s+)?user\b[\s\S]{0,40}\b(?:is|was)\s+(?:working on|managing)\b[\s\S]{0,100}\b(?:project|codebase|workspace)\b(?![\s\S]{0,80}\b(?:confirmed|verified|completed|fixed|changed|created|deployed|passed|failed|blocked)\b)/i,
  /\b(?:the\s+)?user\b[\s\S]{0,40}\bhas\s+(?:a|an)\b[\s\S]{0,80}\bproject\b/i,
  /\b(?:opened?|scanned?|listed?|read|ran|executed|called|invoked|checked|reviewed|analyzed)\b[\s\S]{0,120}\b(?:file|files|directory|directories|command|tool|codebase|contents?|structure)\b(?![\s\S]{0,80}\b(?:confirmed|verified|proved|failed|error|root cause|fixed|changed|created|removed|deployed|passed)\b)/i,
  /(?:正在|执行|运行|打开|扫描|检查|查看|分析|审查|列出|读取)[^。；\n]{0,80}(?:文件|目录|命令|工具|代码库|代码结构|文件结构|依赖|内容|测试覆盖)(?![^。；\n]{0,60}(?:确认|验证|证明|失败|报错|根因|修复|变更|创建|删除|部署|通过))/,
  /用户[^。；\n]{0,30}(?:正在|目前在)(?:处理|管理|开发)[^。；\n]{0,60}(?:项目|代码库|工作区)(?![^。；\n]{0,60}(?:确认|验证|完成|修复|变更|创建|部署|通过|失败|阻塞))/,
];

const GENERIC_PERSONA_PATTERNS: RegExp[] = [
  /\buser\b[\s\S]{0,60}\b(?:is (?:working on|managing|analyzing|reviewing|checking)|has (?:a|an) [^.!?]{0,40}project)\b/i,
  /用户[^。；\n]{0,30}(?:正在|目前在)(?:处理|管理|分析|审查|检查|开发)[^。；\n]{0,60}(?:项目|代码库|文件)/,
];

const SENSITIVE_CONTENT_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_ -]?key|access[_ -]?token|secret[_ -]?key|password)\s*[:=]\s*[^\s,;]{8,}/i,
];

/**
 * Detect a framework-generated tool-process envelope before the LLM call.
 * L0 intentionally keeps these messages for audit; they are never L1 candidates.
 */
export function isToolProcessEnvelope(content: string): boolean {
  const matches = TOOL_PROCESS_ENVELOPE_PATTERNS.filter((pattern) => pattern.test(content)).length;
  return /\[Codex\s*工具过程\]/i.test(content) || matches >= 2;
}

/** Detect an action-log paraphrase that has no durable result or decision. */
export function isLowValueProcessMemory(content: string): boolean {
  const normalized = content.replace(/\s+/g, " ").trim();
  return LOW_VALUE_PROCESS_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function containsSensitiveMemoryContent(content: string): boolean {
  return SENSITIVE_CONTENT_PATTERNS.some((pattern) => pattern.test(content));
}

/**
 * Deterministic post-LLM gate. The LLM may propose memories, but only candidates
 * with valid provenance, type, priority and durable value can reach dedup/write.
 */
export function evaluateL1MemoryCandidate(params: {
  content: unknown;
  type: MemoryType | null;
  priority: unknown;
  sourceMessageIds: unknown;
  allowedSourceMessageIds: ReadonlySet<string>;
}): L1QualityDecision {
  const content = typeof params.content === "string" ? params.content.trim() : "";
  if (!content) return { accepted: false, reason: "missing-content" };
  if (containsSensitiveMemoryContent(content)) return { accepted: false, reason: "sensitive-content" };
  if (isLowValueProcessMemory(content)) return { accepted: false, reason: "low-value-process" };
  if (!params.type) return { accepted: false, reason: "invalid-type" };
  if (params.type === "persona" && GENERIC_PERSONA_PATTERNS.some((pattern) => pattern.test(content))) {
    return { accepted: false, reason: "generic-persona" };
  }

  const priority = params.priority;
  if (typeof priority !== "number" || !Number.isFinite(priority) || priority < -1 || priority > 100) {
    return { accepted: false, reason: "invalid-priority" };
  }
  if (priority === -1 && params.type !== "instruction") {
    return { accepted: false, reason: "invalid-priority" };
  }
  if (priority !== -1 && priority < MIN_PRIORITY[params.type]) {
    return { accepted: false, reason: "below-priority-threshold" };
  }

  if (!Array.isArray(params.sourceMessageIds) || params.sourceMessageIds.length === 0) {
    return { accepted: false, reason: "missing-source-message-ids" };
  }
  const sourceIds = params.sourceMessageIds.map(String);
  if (sourceIds.some((id) => !params.allowedSourceMessageIds.has(id))) {
    return { accepted: false, reason: "source-message-id-outside-batch" };
  }

  return { accepted: true };
}
