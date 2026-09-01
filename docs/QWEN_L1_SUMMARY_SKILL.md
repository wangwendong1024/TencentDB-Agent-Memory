# Qwen L1 Summary Quality Skill

The macOS Tencent Agent Memory deployment uses the native Agent Memory Skill
`qwen-l1-summary-quality` as the versioned rule source for Qwen-based L1 offload
summaries.

- Current Skill ID: `skl-qfgCBA9BWMNV`
- Integrated version: `1`
- Integration point: `MemoryCore/src/offload_server/prompts/l1-prompt.ts`
- Runtime validation: `MemoryCore/src/offload_server/offload-task-executor.ts`

The prompt requires one output entry per input Tool Pair, exact ID and timestamp
copying, evidence-based status wording, and strict JSON. The executor then rejects
unknown or duplicate IDs, restores input order and timestamps, truncates overlong
summaries, and creates a visible fallback for missing or empty entries.

When the Skill is updated, review the new Skill version, synchronize the bounded
rules into the L1 prompt, update the version above and in the prompt comment, then
run the L1 parser tests and an end-to-end Qwen sample before deployment.

No API key, token, cookie, or environment value may be stored in the Skill or this
document.
