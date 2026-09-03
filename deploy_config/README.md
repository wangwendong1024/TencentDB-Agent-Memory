# DreamList Compose Deployment

~~This directory only documented the Ubuntu deployment path.~~
~~The macOS Docker Desktop path used `docker-compose.macos.yml`,
`macos.env.example`, and `deploy-macos.sh`.~~
~~The macOS Docker Desktop path now uses `docker-compose.macos.yml`,
`docker-compose.pipeline-paused.yml`, `macos.env.example`, and
`deploy-macos.sh`. The deployment script always includes the paused overlay,
so a restart cannot silently resume historical L1/L2/L3 consumption.~~
The macOS Docker Desktop path uses `docker-compose.macos.yml`,
`macos.env.example`, and `deploy-macos.sh`. A normal deployment explicitly
runs the pipeline worker even if an older `.env` still contains a paused value.
Use `deploy-macos.sh --pipeline-paused` only for an explicit emergency hold;
that mode adds `docker-compose.pipeline-paused.yml`. The next normal deployment
returns the worker to running mode. Shared Hub images are reused by default;
set `PULL_SHARED_IMAGES=1` only for an intentional image refresh. A local Proxy
build is never overwritten by that pull. Set `BUILD_MEMORY_CORE_IMAGE=1` or
`BUILD_PROXY_IMAGE=1` to rebuild the corresponding versioned local image with
the same npm mirror and Docker build proxy. After both images pass deployment
acceptance, set their build flags to
`0`; restart-only runs require the exact local tags and do not refill BuildKit
cache. Both Proxy services mount `/tmp` as a bounded tmpfs so the tsx loader can
start even when Docker's overlay storage is under pressure. The auth
verifier sends its service token as `Authorization` only to
`/v3/meta/auth/verify`; the runtime
token is never committed.
Memory Core SQLite uses the required external
Docker volume `MEMORY_CORE_VOLUME_NAME`, keeping WAL/checkpoint I/O inside
Docker's Linux VM instead of the macOS `grpcfuse` bind mount.

Memory Core also persists the standalone pipeline queue, session counters, and
timers to `.metadata/pipeline-state.json` in that named volume. A container
recreate reloads queued work automatically; leased but unacknowledged tasks are
replayed. To bridge an older memory-only Core without losing its pending session
scopes, use the guarded one-time recreate command:

```bash
DOCKER_BIN=/usr/local/bin/docker ./deploy_config/deploy-macos.sh \
  --pipeline-paused --restore-pipeline-recovery
```

It builds the replacement first, stops Hub/Proxy ingress, waits five seconds
for tail writes, then samples a fresh content-free manifest every two seconds.
Only two consecutive matching consistency fingerprints may advance the bridge;
after 15 changing samples it fails closed, leaves the old Core running, and
restores ingress. The consistency fingerprint includes canonical pipeline and
scope evidence plus complete L0/L1 watermarks, so every ingress path must be
quiesced, including direct MCP clients and SSH tunnels that bypass Hub/Proxy.
Persistent writers make the bridge fail closed without stopping Core. Once
stable, it stops the only state writer, dry-runs and
applies the restore in a network-isolated one-shot container, and starts the
replacement paused. Before the state change it runs SQLite `quick_check`, checkpoints WAL,
and writes a verified full-volume archive under `runtime/recovery-backups/`;
the restore receipt records both image IDs, the manifest/state hashes, counts,
and backup path. Never run the restore script inside a live Core. Because the
old local backend cannot expose process-local timers and buffers, the bridge
conservatively registers every tenancy scope that has durable L0 data, not only
the scopes already visible in its queue. `PIPELINE_RECOVERY_MAX_SESSIONS`
(default `50`) is a hard bridge limit. All recovered scopes start in the
durable held set, so recreating or unpausing Core spends no LLM calls by itself.
The deploy script always enables ordinary L1 drain and always disables automatic
recovery release, overriding stale `.env` toggles. Consequently a normal
deployment cannot remain silently paused, while every historical recovery scope
requires a separate reviewed release. Each release processes at most one L1
batch before any remaining backlog is held again. Recovery L1 tasks never
cascade into L2/L3 automatically; downstream historical reconstruction is a
separate cost-reviewed operation.
The first durable recovery task also establishes a permanent agent/profile-level
downstream fence before its L1 body can run. While that fence exists, later
ordinary L1 completions record pending L2 work but do not arm L2 timers, and any
already queued L2/L3 task is acknowledged without executing or cascading. The
fence survives task ACK, release retries, and container restarts. This release
does not expose a clear operation; a future downstream-recovery approval flow
must define an idempotent clear-and-enqueue transaction. Inspect the current
count and exact profile scopes in
`/v2/pipeline/status.data.downstream_recovery_fences`.
Release only the reviewed number of held recovery scopes; the default is one,
and every released scope runs at most one additional L1 batch before it is held
again:

```bash
/usr/local/bin/docker exec tdai-memory-core \
  node /app/scripts/release-pipeline-recovery.mjs \
    --release-id recovery-20260903-batch-001 --max-sessions 1 \
    --instance-id default --team-id team-reviewed \
    --agent-id agent-reviewed --session-id session-reviewed
```

The operator must choose a new `--release-id` for each newly approved batch and
reuse that exact id, limit, and four-part scope for every retry. Exact-scope mode
requires `--max-sessions 1`; Core verifies that exactly one matching recovery task
is held and that no same-scope recovery is already queued or in flight before it
changes durable state. The complete scope is stored in both the Core idempotency
ledger and the helper receipt. The helper creates its mode-`0600` pending operation before calling Core; Core
replays the recorded result for identical parameters and returns `409` if the
id is reused with a different limit or scope. Success is recorded in an immutable
receipt before the pending file is removed.
Calls without scope flags remain supported for compatibility, but select held
recovery tasks by queue order and should not be used for targeted recovery.
If Core stops with an approved recovery L1 still in flight, restart reconciliation
returns that exact scope to held (coalescing any queued retry) and requires a new
reviewed release id before it can run again.

This authenticated localhost call never changes sticky `.env` flags. Confirm
`held`, `queued`, and their exact scopes through `/v2/pipeline/status` before
each subsequent release. The bridge is resumable after an interrupted stop or
container replacement: it reuses the immutable manifest, receipt, image digest,
and verified backup. It refuses digest drift and refuses a second bridge after
the successful deployment marker is written.

The repository Proxy includes a narrowly scoped SiliconFlow compatibility rule
for `THUDM/GLM-Z1-9B-0414`: a `tool_choice=required` request pins the first
valid function in request order as a named choice. Only a request without any
valid function falls back to `auto`. This avoids the provider's HTTP 200
response with an empty `choices` array and its multi-tool `auto` timeout;
other providers, models, and tool-choice modes are left unchanged.

Run `migrate-macos-core-data.sh` once, with Core stopped, when upgrading an
existing bind deployment. The migration refuses an existing destination and
verifies hashes, counts, bytes, and every SQLite database before marking the
volume ready. See `../docs/MCP_MACOS_DOCKER_COMPOSE_CN.md`.

~~The Proxy configuration generators could finish as one-shot containers.~~
On macOS, `tdai-proxy-config-init` and `tdai-llm-proxy-config-init` are
persistent configuration keepers with `restart: unless-stopped`. They
atomically create and continuously verify their shared Proxy configurations,
and each Proxy waits for its keeper's healthy status. The LLM-only Proxy also
overrides the image health check to use its configured port `8097` instead of
the image default `8096`.

Windows clients now install `install-windows-mcp-tunnel.ps1` once. The tunnel
runs as a current-user Scheduled Task. ~~It relied only on Task Scheduler's
restart-on-failure policy.~~ It now combines logon and one-minute watchdog
triggers with `MultipleInstances=IgnoreNew`, and gives every IDE a stable
loopback MCP URL without recurring shell commands. Use `-Status`
to inspect it, rerun the install command to update or repair it, and use
`-Uninstall` to remove only the named tunnel task and local state.

This directory deploys the Team Memory stack:

- `agentmemory/memory-core:1.0.0`
- ~~`agentmemory/memory-hub:1.0.0` (Panel + Knowledge)~~
- ~~`dreamlist/memory-hub:2.0.0-github-auth` (private GitHub HTTPS patch)~~
- `dreamlist/memory-hub:2.0.2-http-private` (public HTTP(S), Git-only proxy, and exact-host-scoped private token-file authentication)
- `agentmemory/memory-proxy:1.0.0`

## Runtime files

Copy `.env.example` to `.env` and replace every placeholder. Real credentials
belong only in `.env`; `.env`, `secret.txt`, `.admin-key`, and `runtime/` are
ignored by Git.

Private GitHub credentials belong in a separate root-only file, not `.env`:

```bash
install -d -m 700 ./secrets
umask 077
read -rsp 'GitHub PAT: ' github_pat; printf '\n'
printf '%s' "$github_pat" > ./secrets/github-token
unset github_pat
chmod 600 ./secrets/github-token

sed -i "s#^KNOWLEDGE_GITHUB_TOKEN_PATH=.*#KNOWLEDGE_GITHUB_TOKEN_PATH=$PWD/secrets/github-token#" .env
sed -i 's#^KNOWLEDGE_GITHUB_TOKEN_FILE=.*#KNOWLEDGE_GITHUB_TOKEN_FILE=/run/secrets/github-token#' .env
docker compose --env-file .env up -d --no-deps --force-recreate memory-hub
```

Use a fine-grained PAT limited to the target repository with `Contents: Read`.
The token is never stored in the repository URL or Docker environment value.

~~CodeGraph repository sync accepted public HTTPS URLs only.~~ It now accepts
public HTTP(S) repository URLs, private `github.com` HTTPS authentication, and
trusted private HTTP(S) Git through an exact-host-scoped token file. SSH remains
unsupported. Plain HTTP should be limited to trusted
networks. Private and loopback targets stay blocked while
`KNOWLEDGE_SSRF_CHECK=on`; set it to `off` only for a fully trusted internal
repository, then recreate `memory-hub`.

For a generic private HTTP(S) Git host, mount a separate 0600 token file through
`KNOWLEDGE_GIT_HTTP_TOKEN_PATH`, set the fixed container path in
`KNOWLEDGE_GIT_HTTP_TOKEN_FILE`, and set `KNOWLEDGE_GIT_HTTP_AUTH_HOST` to the
exact `host[:port]` from `repo_url`. `KNOWLEDGE_GIT_HTTP_USERNAME` defaults to
`oauth2`. The AskPass helper refuses to return this credential for any other host.

GitHub URLs remain HTTPS. `KNOWLEDGE_GIT_HTTP_VERSION=HTTP/1.1` only pins the
HTTP protocol negotiated inside TLS, which avoids HTTP/2 failures on some
Clash/Nginx CONNECT paths while preserving certificate verification. Set it to
`auto` only when the network path supports normal Git/cURL negotiation. For an
HTTP CONNECT proxy, keep `HTTPS_PROXY=http://<proxy-host>:<port>`.

This deployment sets `KNOWLEDGE_HTTPS_PROXY=http://host.docker.internal:7897`
and maps it only to the Hub container's `HTTPS_PROXY`. GitHub HTTPS therefore
uses the Ubuntu host Nginx/Clash pool, while Memory Core and other internal HTTP
traffic remain direct.

If Docker Desktop cannot route back to a repository exposed by the host, set
`KNOWLEDGE_GIT_HTTP_PROXY=http://host.docker.internal:<port>`. This becomes a
command-scoped Git `http.proxy` setting and does not proxy Hub's internal HTTP
data plane. Proxy URLs containing credentials are rejected.

The deployment enables CodeGraph polling every minute through
`KNOWLEDGE_AUTO_SYNC_*`. This is near-real-time polling rather than a GitHub
webhook; each ready CodeGraph is fetched and re-indexed by the worker pool.

## Build the patched Hub image

The Ubuntu host may be unable to pull `node:22-slim` when its Docker daemon still
points at an unavailable proxy. In that case, build a deterministic patch image
from the already-cached `agentmemory/memory-hub:1.0.0` image. The current source
and release image use the same Knowledge dependency manifest; only the rebuilt
`dist` and the scoped AskPass helper are replaced.

```bash
mkdir -p runtime/knowledge-dist
# Copy a verified `npm run build` output into runtime/knowledge-dist/ and copy
# MemoryKnowledge/bin/github-askpass.mjs into runtime/github-askpass.mjs.
chmod 700 build-memory-hub-github-auth.sh
./build-memory-hub-github-auth.sh
```

## Build and enable the MemoryCore MCP image

The published `agentmemory/memory-core:1.0.0` does not contain this branch's
Streamable HTTP MCP implementation. Build the current source, then opt in:

```bash
chmod 700 build-memory-core-mcp.sh
./build-memory-core-mcp.sh
sed -i 's#^MEMORY_CORE_IMAGE=.*#MEMORY_CORE_IMAGE=dreamlist/memory-core:2.0.0-mcp#' .env
sed -i 's#^TDAI_MCP_ENABLED=.*#TDAI_MCP_ENABLED=true#' .env
docker compose --env-file .env up -d --no-deps --force-recreate memory-core
```

`TDAI_MCP_ALLOWED_ORIGINS` stays empty for native MCP clients that do not send
an Origin header. Add exact browser origins only when a browser MCP client is
required. MemoryCore remains bound to `CORE_BIND_ADDRESS`; expose `/mcp` through
the approved Nginx/VPN path rather than publishing the entire Core API.

The MCP request uses the member's personal `sk-mem` key as its incoming Bearer,
then binds that identity to `x-tdai-team-id`, `x-tdai-agent-id`, and optional
session/task headers. It does not use `MEMORY_CORE_GATEWAY_API_KEY` as the member
identity.

The default host ports avoid the Ubuntu Netdata listener on `127.0.0.1:8125`:

| Endpoint | Host port |
| --- | ---: |
| Panel | `18125` |
| Memory Core | `18420` |
| Knowledge | `18424` |
| Proxy | `18096` |

## Deploy

```bash
chmod 700 prepare-runtime-env.sh deploy.sh init-admin.sh configure-nps.sh build-memory-core-mcp.sh
./prepare-runtime-env.sh
./deploy.sh
./configure-nps.sh
```

`PUBLIC_BIND_ADDRESS=0.0.0.0` publishes Panel and Proxy on every Ubuntu
interface, so both are reachable through LAN and VPN addresses. Memory Core and
Knowledge stay on `127.0.0.1`; the containers use their private Docker network
for those internal data-plane calls. `configure-nps.sh` updates the existing NPC
configuration idempotently and maps only Panel and Proxy. It creates a timestamped
backup before restarting `npc.service`; Memory Core and Knowledge are never added
to the public NPS listener.

The generated admin key is stored in `.admin-key` with mode `0600`. Do not print
or commit it; read it only when logging into Panel or configuring an Agent client.

## macOS Codex team-member onboarding

`install-macos-codex-agentmemory.sh` installs user-level Codex hooks for member
`usr-k7lw8yfic7` in Team `team-k64i575m8t`. It accepts exactly one canonical
`dreamlistProject` root, hidden-prompts for that member's `sk-mem` user key,
verifies the key identity and Team membership through the public Hub, creates or
reuses a user-owned Agent, and shares that Agent's Chat Memory with the Team.
~~The installer previously embedded one environment's public Hub as a default.~~
`TDAI_MEMORY_HUB_URL` is now required so the deployment endpoint remains an
explicit, reviewable runtime setting rather than repository code.

Run it from a checkout of this repository and pass the aggregate DreamList root:

```bash
chmod 700 deploy_config/install-macos-codex-agentmemory.sh
TDAI_MEMORY_HUB_URL="http://memory-hub.example.com:18125" \
  ./deploy_config/install-macos-codex-agentmemory.sh "/absolute/path/to/dreamlistProject"
```

The key is stored only in `~/.agentmemory/tencentdb-user-key` with mode `0600`.
The installer merges `~/.codex/hooks.json` without replacing unrelated hooks,
then runs both an allowed-root import smoke test and a denied-parent-path test.

Detailed Chat Memory capture is incremental and ordered within the original
Codex session:

| Hook | Chat Memory content |
| --- | --- |
| `UserPromptSubmit` | User prompt, timestamped and split safely when it exceeds one L0 message |
| `PostToolUse` | Redacted tool name, call id, input, and model-visible response |
| `Stop` | Every surfaced assistant `commentary` process update and `final_answer` from the transcript |
| `SessionEnd` | Final transcript-tail recovery if the last `Stop` delivery was missed |

The transcript cursor is stored in
`~/.agentmemory/tencentdb-transcript-state/`; retryable deliveries remain in
`~/.agentmemory/tencentdb-queue/`. Tool/process messages are bounded and split
to respect the 8192-character L0 message contract, and every chunk carries the
original event time so stage conclusions remain reconstructable in order.
Every queued chunk also carries a deterministic message ID derived from the
source event identity, isolation scope, role, chunk position, and a SHA-256
content digest. The MCP tool schema
must preserve that ID through `/v3/conversation/add`; otherwise a retry receives
a new server-generated ID and silently duplicates L0. Legacy queue files that
predate stable IDs must be archived out of the live queue before re-enabling a
long-running transport, rather than replayed repeatedly. Installed Hook workers
also fail closed by moving any queued batch with a missing or invalid message ID
to quarantine before opening the network transport.
Passwords, tokens, cookies,
private keys, and common credential formats are redacted before queueing.
Hidden model reasoning is not exposed by Codex hooks and is deliberately not
read; only user-visible process messages, stage conclusions, and tool evidence
are synchronized.

~~After installation, trust the two new user hooks.~~ After installation, start
Codex inside the allowed root, run `/hooks`, and trust the four new user hooks;
Codex skips new or changed non-managed hooks until they are reviewed.

## Windows Codex detailed-session parity

Windows uses the same generated Node.js hook runtime and four-event capture
contract. Keep the runtime files outside the repository so credentials and
machine-specific endpoints are never committed:

- `%USERPROFILE%\.cursor\hooks\agentmemory-observe.mjs`
- `%USERPROFILE%\.cursor\hooks\agentmemory-observe.cmd`
- `%USERPROFILE%\.codex\hooks.json`
- `%USERPROFILE%\.agentmemory\tencentdb-sync.json`
- `%USERPROFILE%\.agentmemory\tencentdb-user-key`

In `tencentdb-sync.json`, set `allowedRoots` to the exact canonical DreamList
root and enable `captureProcessMessages` and `captureToolEvents`. Do not add its
parent or a wildcard. The Windows comparison is case-insensitive, but it still
requires the current workspace to be the allowed root itself or a descendant.
The state and retry directories remain under `%USERPROFILE%\.agentmemory`.

After changing `hooks.json`, open `/hooks` in Codex and trust the four user
hooks. A valid deployment must pass both `--check-path` for the DreamList root
and a denied-parent-path test, then confirm that prompt, tool evidence, surfaced
process messages, final answers, and `SessionEnd` recovery retain one session
identifier without uploading hidden reasoning.
