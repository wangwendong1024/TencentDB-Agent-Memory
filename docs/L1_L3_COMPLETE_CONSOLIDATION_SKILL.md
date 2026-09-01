---
name: l1-l3-complete-consolidation
description: Reliably consolidate L0 conversations into complete L1, topic-isolated L2, and evidence-based L3 while preventing timeout, lock-conflict, and cursor-driven task loss.
category: memory-pipeline
source: codex
---

# L1→L3 Complete Consolidation Skill

## Objective

Reliably turn L0 conversations into complete, traceable L1 atomic memories, topic-isolated L2 scenes, and evidence-based L3 operating guidance without timeout-driven loss.

## Runtime rules

1. L1 keeps source identifiers, chronological order, and timestamps; malformed model output is repaired or replaced by an explicit fallback.
2. L2 reads a bounded batch of 16 oldest records. Records sharing the boundary timestamp stay in the same batch.
3. The L2 cursor advances only to the newest record that was successfully persisted. A timeout, tool failure, or zero-memory extraction must not advance it.
4. If more records remain, enqueue the next L2 batch after releasing the profile lock. Run L3 only after the final L2 batch.
5. Lock contention never ACKs and discards work. Enqueue a durable replacement first, ACK the original second; if enqueue fails, stale-message recovery retains the original.
6. L2 keeps unrelated repositories, products, and business topics in separate scene files. Claims must be traceable to input memories.
7. L3 retains stable existing guidance, derives only repeated evidence-backed facts, and never turns transient infrastructure details into user identity.

## Acceptance gates

- No `dropping task` path for L1/L2/L3 lock conflicts.
- No cursor movement when L2 extraction fails.
- Backlogs larger than 16 records drain across durable batches and finish with one L3 cascade.
- Logs show bounded batch size, cursor progression, and `hasMore` until drained.
- L2 scenes remain topic-isolated; L3 contains no unsupported claims or transient secrets.
