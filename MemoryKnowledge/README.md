# MemoryKnowledge（Knowledge Service）

本目录是 monorepo 内的 **Knowledge Service（KS）**：用户侧 Wiki + Code-Graph 引擎。  
管控面在 [`../MemoryPanel`](../MemoryPanel/)。

默认端口 **8421**，API 前缀 **`/v3`**。

## 做什么

| 能力 | 说明 |
| --- | --- |
| **LLM-Wiki** | 上传/拉取文档 → LLM 抽取结构化页面 → FTS5 全文检索 + 知识图谱 |
| **Code-Graph** | `git clone` 仓库 → CodeGraph 索引（符号、调用、文件树）→ 探索查询 |
| **Auto-Sync**（可选） | 定时扫描 code-graph，FIFO 队列 + worker pool 自动拉取 git 更新并重建索引。默认关闭，见下方「可选：Auto-Sync」。 |
| **Tools** | `POST /v3/tools/list`、`/v3/tools/call`，供 Agent / Kernel 自发现调用 |
| **状态回调** | ingest/sync 完成后回调 Panel（`TMC_CALLBACK_URL`），再写远端 meta / knowledge |

单独 `pnpm dev` 可以起服务；产品链路里必须有 Panel 推 `llm_binding`、收 callback、写远端元数据。

## 源码结构

```text
MemoryKnowledge/
├── src/
│   ├── server.ts           # Hono 入口：挂路由、Swagger、启动监听
│   ├── module.ts           # 组装 store / wiki / code-graph / 队列 / 恢复
│   ├── config.ts           # 环境变量
│   ├── callback.ts         # → Panel status-callback
│   ├── telemetry.ts        # 可选 Langfuse（未配 KEY 则关闭）
│   ├── routes/             # wiki / code-graph / tools / llm-binding / health
│   ├── engines/
│   │   ├── wiki/           # ingest-v2、索引、图谱搜索
│   │   └── code/           # CodeGraph bridge
│   ├── store/              # SQLite（Drizzle）+ 构建队列 + llm_binding
│   ├── source-fetcher/     # Git 拉取
│   ├── mcp/                # Knowledge 查询专用 MCP stdio（转发到本机 HTTP API）
│   ├── db/                 # schema / client
│   └── middleware/
├── docs/                   # 设计与 API 细节
├── Dockerfile              # KS 单镜像（可选）
└── docker-compose.yml      # 本地一键跑 KS 容器（可选）
```

## 本地启动

生产/联调若要用 **Panel + KS 一体镜像**，直接拉 [`agentmemory/memory-hub`](https://hub.docker.com/r/agentmemory/memory-hub)（用法见 [`../deploy/panel-knowledge-combined/README.md`](../deploy/panel-knowledge-combined/README.md)）。下面是只跑本服务源码的方式：

```bash
cd MemoryKnowledge
pnpm install --ignore-workspace
cp .env.example .env
# 编辑 .env（见下）
pnpm dev
```

```bash
curl -s http://127.0.0.1:8421/health
# Swagger: http://127.0.0.1:8421/docs
```

与 Panel 联调时（Panel 默认 `8123`），KS `.env` 至少：

```dotenv
PORT=8421
API_PREFIX=/v3
KNOWLEDGE_DATA_DIR=./data
KNOWLEDGE_DB_PATH=./data/knowledge.db
KNOWLEDGE_PUBLIC_BASE_URL=http://127.0.0.1:8421/v3   # Agent 可达，必须含 /v3
TMC_CALLBACK_URL=http://127.0.0.1:8123               # Panel 根地址，不要带 callback path
LLM_MODE=proxy
LLM_MODEL=Memory-Model
```

Panel 侧（Panel 自己的 `.env`，不是 KS）：

```dotenv
KNOWLEDGE_SERVICE_URL=http://127.0.0.1:8421
```

| 变量 | 谁读 | 带 `/v3`？ |
| --- | --- | --- |
| `KNOWLEDGE_PUBLIC_BASE_URL` | KS → 写入资源 `service_url` | 要 |
| Panel `KNOWLEDGE_SERVICE_URL` | Panel → 调 KS 管理 API | 不要 |
| `TMC_CALLBACK_URL` | KS → 回调 Panel | 不要（只填根） |

`LLM_MODE=proxy`（默认）：Wiki 用 Panel 按 `x-tdai-service-id` 推送的 `llm_binding`，本地不必起 Proxy。  
`LLM_MODE=custom`：在 `.env` 设 `LLM_API_KEY` / `LLM_BASE_URL`（及可选 `LLM_PROTOCOL=anthropic`）。

## 私有 HTTP(S) Git 仓库

~~CodeGraph 支持公开 HTTPS 仓库，以及使用 fine-grained PAT 的 `github.com` 私有 HTTPS 仓库。~~
CodeGraph 现支持公开 HTTP(S) 仓库、使用 fine-grained PAT 的 `github.com` 私有 HTTPS 仓库，以及通过精确 host 限定凭据的可信私有 HTTP(S) Git。SSH 仓库支持 `git@host:path` 和 `ssh://`，需在代码平台授权所属用户的公钥。使用平台登录令牌的仓库仅允许 HTTPS，令牌由当前 Git 子进程的 AskPass 提供。公开 HTTP 不提供传输加密，只建议用于可信网络；私网/环回仓库默认由 SSRF 防护拦截。

Token 只从文件读取，不要写进仓库 URL 或 `.env` 真值：

```bash
install -d -m 700 ./secrets
umask 077
read -rsp 'GitHub PAT: ' github_pat; printf '\n'
printf '%s' "$github_pat" > ./secrets/github-token
unset github_pat
chmod 600 ./secrets/github-token
```

源码运行时设置 `KNOWLEDGE_GITHUB_TOKEN_FILE=./secrets/github-token`。容器运行时只读挂载该文件，并设置容器内路径：

```bash
-v "$PWD/secrets/github-token:/run/secrets/github-token:ro" \
-e KNOWLEDGE_GITHUB_TOKEN_FILE=/run/secrets/github-token
```

~~镜像内 AskPass 只会对 `github.com` 返回凭据。~~ GitHub 专用凭据仍只响应 `github.com`；通用凭据只响应显式配置的精确 host。上述文件凭据不进入 repo URL、Git 命令参数或 CodeGraph 数据库。建议 PAT 仅授权目标仓库的只读权限。

通用私有 Git 使用单独的 0600 Token 文件，并同时设置 `KNOWLEDGE_GIT_HTTP_TOKEN_FILE`、`KNOWLEDGE_GIT_HTTP_AUTH_HOST=<host[:port]>` 和可选的 `KNOWLEDGE_GIT_HTTP_USERNAME`（默认 `oauth2`）。AskPass 只在请求的 host 与配置完全一致时返回该凭据；不要在 host 配置中加入 scheme、路径或用户信息。

GitHub HTTPS 拉取默认设置 `KNOWLEDGE_GIT_HTTP_VERSION=HTTP/1.1`。这仍然是 HTTPS：TLS 与证书校验都保持开启，只把 TLS 隧道内的 HTTP 协议固定为 1.1，以规避部分 Clash/Nginx HTTP CONNECT 链路拒绝 HTTP/2。需要恢复 Git/cURL 自动协商时设为 `auto`；也可显式设为 `HTTP/2`。私有 GitHub 不要改用 `http://github.com/...`，也不要关闭 `http.sslVerify`。

默认 `KNOWLEDGE_SSRF_CHECK=on`，因此 `127.0.0.1`、`localhost`、RFC1918 私网和 link-local HTTP(S) 仓库仍会被拒绝。仅在完全可信的内网部署中，可显式设置 `KNOWLEDGE_SSRF_CHECK=off` 后重启 Knowledge Service；该开关同时作用于 SSH 的私网地址检查，不会自动配置凭据。

容器需要经宿主机 Nginx/Clash 出站时，可设置 `KNOWLEDGE_GIT_HTTP_PROXY=http://host.docker.internal:<port>`；它通过 command-scoped `git -c http.proxy=...` 只作用于 Git 子进程，不会把 Memory Core 等内部 HTTP 调用送进代理。既有 `KNOWLEDGE_HTTPS_PROXY` 仍可用于 GitHub HTTPS 的 HTTP CONNECT 路径。

## 常用命令

```bash
pnpm dev          # HTTP API（tsx 热更）
pnpm dev:mcp      # Knowledge-only MCP stdio（另开终端；需 HTTP 已起）
pnpm typecheck
pnpm test
pnpm build        # tsdown → dist/
```

> 此处 `knowledge-mcp` 只提供 Wiki/CodeGraph 的 12 个只读查询工具。~~它不是完整 Agent Memory 的 MCP 入口。~~ L0–L3 Chat Memory 的远程 Agent 接入使用 MemoryCore 的 Streamable HTTP `/mcp`，见 [`docs/MCP_AGENT_INTEGRATION_CN.md`](../docs/MCP_AGENT_INTEGRATION_CN.md)。

## 可选：ClickHouse 工具调用埋点

默认关闭。设置以下环境变量后，Knowledge Service 会把 `POST /v3/tools/call` 写入与 Memory/Skill 兼容的 `tool_call_logs`；启动时会幂等建表，批写或建表失败均不阻断业务请求。

```dotenv
KNOWLEDGE_CLICKHOUSE_ENABLED=true
KNOWLEDGE_CLICKHOUSE_URL=http://clickhouse.example.com:8123
KNOWLEDGE_CLICKHOUSE_DATABASE=default
KNOWLEDGE_CLICKHOUSE_TABLE=tool_call_logs
KNOWLEDGE_CLICKHOUSE_USER=knowledge_writer
KNOWLEDGE_CLICKHOUSE_PASSWORD=              # 仅从环境注入，不写入代码
```

可选调优项见 `.env.example`。若调用方传入 `x-conversation-id`、`x-tdai-user-id`、`x-tdai-team-id`、`x-tdai-agent-id`、`x-tdai-agent-source`、`x-tdai-space-id`、`x-tdai-turn-seq`，这些维度会一并入库；缺失时对应列为空。请求正文递归脱敏并截断到 512 bytes。

## 可选：Langfuse

配置 `LANGFUSE_PUBLIC_KEY` + `LANGFUSE_SECRET_KEY`（及可选 `LANGFUSE_BASE_URL`）即可上报 Wiki LLM 调用。  
未配置时关闭 Trace，不影响业务。

## 可选：Auto-Sync

默认关闭。设置 `KNOWLEDGE_AUTO_SYNC_ENABLED=true` 后，Knowledge Service 会定时扫描 code-graph，以 FIFO 队列 + worker pool 自动拉取 git 更新并重建索引。

```dotenv
KNOWLEDGE_AUTO_SYNC_ENABLED=true
KNOWLEDGE_AUTO_SYNC_SCAN_INTERVAL_MIN=10   # 扫描间隔（分钟），范围 1–60
KNOWLEDGE_AUTO_SYNC_MAX_CONCURRENT=3       # 最大并发 sync worker 数，范围 1–20
```

启动后延迟 30 秒执行首次扫描；禁用期间调用 `POST /v3/auto-sync/trigger` 为空操作（返回 `triggered: false`）。
