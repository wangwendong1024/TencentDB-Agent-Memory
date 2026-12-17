# L1 source navigation and scene isolation (myfeat)

## Scope and integration

Added on 2026-09-09. Independent modules:

- `src/gateway/l1-source-navigation.ts`: optional source references on atomic list/search.
- `src/utils/l1-scene-isolation.ts`: project/source-session grouping and scene boundary policy.
- Matching `.test.ts` files contain isolated regression cases.

Existing source changes are limited to imports/calls in `v2-router.ts` and `pipeline-factory.ts`. This reduces, but cannot eliminate, conflicts with upstream. Existing uncommitted extractor/backfill fixes are preserved. No model, prompt-mode, schema, credential or historical-memory rewrite is included.

## API extension

Atomic query/search retains existing fields and adds:

| Field | Meaning |
| --- | --- |
| `source_message_ids` | Exact contributing L0 IDs from the persisted L1 JSONL record; empty when unavailable |
| `source_session_id` | Source conversation, not the caller's current conversation; omitted if unavailable |
| `source_status` | `available` or `unavailable` |
| `source_reason` | Bounded non-secret diagnostic code when unavailable |

The current MCP proxy forwards these fields without transport changes. IDs are navigation references, not permission grants or proof that L0 still exists. No raw L0 content is returned. Clients must use authorized L0 access and verify the original evidence before trusting a compressed statement. This release does not add a get-L0-by-ID MCP tool.

The reader validates authenticated dimensions and the stored record identity/version before exposing IDs. It does not apply the caller's current session to cross-session L1 recall. Archive work is bounded to 200 result IDs, six candidate shards, 8 MiB per shard, 24 MiB total, and 4096 directory entries; older/oversized/missing data may report unavailable. No archive rewrite occurs. Local directory-list semantics are tested. Existing SQLite `queryL1Records` may load more rows internally despite its recordIds parameter; large-scale retrieval optimization remains separate work.

## Scene policy

Grouping includes team/user/agent/task/session plus hook `source_session:` and `workspace:` headers from the first six lines. Windows path case/separators are normalized. These content markers are routing hints, never authorization. Unknown projects are not silently assigned the last known project. Old checkpoint scene names lack scope identity and are no longer inherited; batch-to-batch scene continuity is deliberately conservative. Headerless messages cannot be reliably separated by project. This prevents the identified inheritance path, not all possible model hallucinations. Existing incorrect summaries remain unchanged.

## Build, deploy and rollback

The normal project image build includes the new files. For this host's tested incremental release:

```sh
cd /Users/hackintosh/Documents/TencentDBAgentMemory/MemoryCore
/usr/local/bin/docker build --network none -f Dockerfile.navigation -t tdai-memory-core:myfeat-l1-navigation-20260909-v4 .
bash ../deploy_config/deploy-navigation.sh tdai-memory-core:myfeat-l1-navigation-20260909-v4
```

`Dockerfile.navigation` overlays four production source files on the existing local base image. It is a host-specific release recipe, not a replacement for the upstream Dockerfile. It does not install packages. The deployment helper only recreates `memory-core`, keeps existing volumes, and does not restart Docker Desktop, Hub or proxies. Source originals are in `/Users/hackintosh/Documents/l1-navigation-20260909/`. Old images remain available.

Rollback (does not undo any newly produced memories):

```sh
bash ../deploy_config/deploy-navigation.sh tdai-memory-core:myfeat-l1-durable-20260903-v5
```

The helper overrides the image for this invocation without rewriting `.env`. Container/host restart retains the selected image, but running the old generic deployment command with the old `.env` image would revert it. Use the helper above for subsequent deployments until the standard release image setting is intentionally updated.

## Verification

49 tests passed: navigation 9, scene isolation 10, extractor quality 16, L0 ingest 6, recovery 6, downstream fence 1, L1 failure cursor 1. Tests ran without networking or production data mounts. Both modified runtime entry modules import successfully. `git diff --check` passes.

Live MCP search after v4 deployment returned `m_1788939219100_5993e9b7` with `source_message_ids=[msg-a4fb9140fec2]`, the historical session, and `source_status=available`. Core health is healthy. New L1 semantic quality still needs observation of actual post-deployment extraction; unit tests and health alone do not establish that acceptance. No commits or pushes were performed.
