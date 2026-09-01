# L1 Long-Term Memory Quality Gate Skill

## Purpose

`durable-l1-memory-quality` prevents tool traces and vague activity logs from entering L1 and contaminating L2/L3. L0 remains an append-only audit source; filtering happens only when deriving higher memory layers.

## Trigger

Apply this skill to every L0→L1 extraction, historical backfill, L1 quality audit, and L1→L2 scene aggregation.

## Tool evidence boundary

Do not discard an entire tool-process envelope: historical high-quality memories often come from verified tool results. Ignore the tool name, invocation action, and input intent; inspect `response` / `result` for observed evidence. If the result proves a durable root cause, change, test outcome, deployment state, artifact, or blocker, extract only that outcome. If it only says that a file was opened, a directory was scanned, or a command was attempted, produce no memory. Never delete the original L0 record.

## Output gate

The model proposes candidates; deterministic code decides whether they may be stored.

- `content` must be non-empty and contain no credential material.
- `type` must be an allowed memory type; missing types are not defaulted.
- `priority` must be numeric and within `-1..100`.
- Minimum priorities are persona 50, episodic 60, instruction 70 (or strict `-1`), and every `work_*` type 70.
- `source_message_ids` must be non-empty and every ID must belong to the current new-message batch.
- Reject action-log paraphrases such as opening files, scanning directories, executing commands, checking contents, or analyzing code structure when no durable result is stated.
- Reject generic persona statements such as “the user is working on a project” or “the user has a Java project.”

## Durable information allowed

Keep only information that can guide a future task:

- a user preference or lasting instruction;
- an accepted decision or constraint;
- a verified root cause or explicit blocker;
- an observed configuration or code change;
- a tested build, deployment, or endpoint result;
- a reusable procedure, criterion, or lesson.

Calling a tool is never evidence of success. A result must state what was observed and how it affects the task.

## L2 isolation

Before L2 scene extraction, apply the low-value action-log filter to each bounded L1 batch. Isolated records are skipped without deletion, and the cursor advances across the complete batch so rejected records cannot cause an infinite retry loop.

## Backfill protocol

1. Keep the pipeline paused while changing or evaluating the gate.
2. Run deterministic tests and an offline shadow replay first.
3. Shadow replay at least 100 historical messages across all affected sessions.
4. Require zero tool-process memories, zero secret matches, zero invalid source links, at least 99% parse success, at least 95% human-reviewed precision, and at most 5% low-value memories.
5. Resume with one worker, one session, and one L1 batch. Inspect accepted and rejected candidates.
6. Only after L1 passes may one bounded L2 batch run; only after L2 passes may L3 run once.
7. Pause immediately on one low-value write, timeout, retry, lock conflict, or non-monotonic cursor.

## Non-goals

- Do not delete L0.
- Do not reject every tool-sourced message; retain verified durable outcomes and reject only action-log paraphrases.
- Do not treat deduplication as a quality gate.
- Do not fix quality by disconnecting the LLM; that creates retries and dead letters.
- Do not run a bulk L1→L3 replay without stage-by-stage acceptance.
