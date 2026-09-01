# macOS Docker Compose 与 MCP 接入

## 部署结果

Memory Core 的 SQLite/WAL 使用带校验标记的 external Docker named volume，
避免 macOS Docker Desktop `grpcfuse` bind mount 在 WAL checkpoint 时产生
I/O 错误。其余运行数据仍位于仓库根目录：

```text
/Users/hackintosh/Documents/TencentDBAgentMemory/
├── deploy_config/.env                 # 0600，LLM 与网关密钥
├── deploy_config/.admin-key           # 0600，MCP 测试用户 key
└── runtime/
    ├── data/memory-core/               # 首次迁移源与切换前离线回滚快照
    ├── data/memory-hub/                # Wiki、CodeGraph、Hub 数据
    ├── data/memory-proxy/              # Proxy 运行数据
    ├── proxy-config/                   # Proxy 生成配置
    ├── llm-proxy-config/               # 仅转发 LLM Proxy 的生成配置
    ├── secrets/                        # 可选 GitHub 只读凭据
    └── mcp-scope.json                  # Team、Agent、Task、Session 标识，不含 key
```

external named volume 不会因普通 `docker compose down` 删除；禁止使用
`docker compose down -v` 或手工删除该卷。首次从旧 bind mount 升级时，
Core 停止且源数据库完成一致性检查后执行：

```bash
cd /Users/hackintosh/Documents/TencentDBAgentMemory
DOCKER_BIN=/usr/local/bin/docker ./deploy_config/migrate-macos-core-data.sh
```

迁移脚本拒绝复用或覆盖已有 volume，复制前后核对 SHA-256 manifest、文件数、
逻辑字节和全部 SQLite `PRAGMA quick_check`，通过后才写就绪标记。

## 启动与验证

首次部署由 `prepare-macos-env.py` 从受保护的临时 key 文件生成 `deploy_config/.env`；生成成功后临时文件会被删除。已存在的 `.env` 不会被覆盖。

```bash
cd /Users/hackintosh/Documents/TencentDBAgentMemory
chmod 700 deploy_config/deploy-macos.sh deploy_config/init-admin.sh
DOCKER_BIN=/usr/local/bin/docker ./deploy_config/deploy-macos.sh
```

脚本依次完成 MemoryCore MCP 镜像构建、~~Hub/Proxy 拉取~~按需 Hub/Proxy 拉取（仅 `PULL_SHARED_IMAGES=1` 时）、Compose 启动、两个常驻 Proxy 配置守护器检查、LLM Proxy 健康检查、管理员初始化、Team/Agent/Task 创建、四个公开端点健康检查和 12 个 MCP Tool 的协议 smoke test。

脚本默认叠加 `docker-compose.pipeline-paused.yml`，强制
`PIPELINE_WORKER_PAUSED=true` 和单并发。默认复用已安装的 Hub/Proxy
镜像，避免普通重启意外漂移；只有显式设置 `PULL_SHARED_IMAGES=1` 才会
刷新这两个共享镜像。

Core 构建默认通过 `DOCKER_BUILD_HTTP_PROXY=http://host.docker.internal:17899`
访问 `NPM_REGISTRY=https://registry.npmmirror.com`；两项均可在 `.env` 覆盖。

### Proxy 配置守护容器

~~`tdai-proxy-config-init` 生成 `config.yaml` 后正常退出。~~

macOS Compose 现在要求 `tdai-proxy-config-init` 常驻：

- 启动时从环境变量原子生成 `runtime/proxy-config/config.yaml`；
- 每 10 秒校验一次配置，文件缺失或被改写时自动恢复；
- 使用 `restart: unless-stopped`，健康检查只验证配置文件已就绪；
- `tdai-proxy` 等待守护容器达到 `healthy` 后才启动；
- 守护进程不监听业务端口，也不会启动第二个 Proxy 实例。

~~`tdai-llm-proxy-config-init` 仍是生成配置后退出的一次性容器。~~

`tdai-llm-proxy-config-init` 现在复用同一个守护程序，以 `llm-only`
模式常驻并维护 `runtime/llm-proxy-config/config.yaml`。`tdai-llm-proxy`
等待该守护容器 `healthy` 后启动；其镜像默认探测 `8096`，Compose 已按
实际监听端口覆盖为 `8097`，避免业务转发正常但状态显示 `unhealthy`。

验收：

```bash
for container in tdai-proxy-config-init tdai-llm-proxy-config-init tdai-llm-proxy; do
  /usr/local/bin/docker inspect "$container" \
    --format '{{.Name}} status={{.State.Status}} health={{.State.Health.Status}} restart={{.HostConfig.RestartPolicy.Name}}'
done
```

预期：三个容器均为 `status=running health=healthy restart=unless-stopped`。

查看状态：

```bash
cd /Users/hackintosh/Documents/TencentDBAgentMemory/deploy_config
/usr/local/bin/docker compose --env-file .env \
  -f docker-compose.yml -f docker-compose.macos.yml \
  -f docker-compose.pipeline-paused.yml ps
```

访问地址：

- Memory Hub：`http://192.168.22.59:18125`
- Memory Proxy：`http://192.168.22.59:18096`
- MCP：Mac 本机 `http://127.0.0.1:18420/mcp`

MemoryCore 和 Knowledge 默认只绑定 `127.0.0.1`。

后台隧道只安装一次。~~任务计划程序仅依赖进程失败后的 RestartOnFailure 重启。~~ 当前同时使用登录触发器和每分钟守护触发器；运行中的任务由 `MultipleInstances=IgnoreNew` 防止重复，进程退出后最迟一分钟拉起。Codex、Cursor 等客户端始终直接连接固定地址 `http://127.0.0.1:18420/mcp`。

在 Windows 仓库根目录只执行一次：

```powershell
.\deploy_config\install-windows-mcp-tunnel.ps1 `
  -Name tencentdb-agent-memory `
  -RemoteHost 192.168.22.59 `
  -RemoteUser hackintosh `
  -LocalPort 18420 `
  -RemoteBindPort 18420
```

安装脚本会完成 SSH 认证/主机密钥检查、端口冲突检查、任务注册、立即启动、每分钟守护拉起和 `/health` 验收。以后重启 IDE 或重新登录 Windows 都不需要再执行 SSH 命令。

查看状态不需要重新填写远端参数：

```powershell
.\deploy_config\install-windows-mcp-tunnel.ps1 `
  -Name tencentdb-agent-memory `
  -Status
```

配置变化或隧道异常时，重新执行首次安装命令即完成幂等更新/修复，不会创建重复任务。

卸载时才执行：

```powershell
.\deploy_config\install-windows-mcp-tunnel.ps1 `
  -Name tencentdb-agent-memory `
  -Uninstall
```

客户端始终连接 `http://127.0.0.1:18420/mcp`。不要把带个人 user key 的 MCP 明文暴露到公网。

## MCP 身份 Header

连接固定绑定一组身份，Tool 参数不能改写这些字段：

```text
Authorization: Bearer <personal-sk-mem-user-key>
x-tdai-service-id: default
x-tdai-team-id: <team-id>
x-tdai-agent-id: <agent-id>
x-tdai-task-id: <task-id>
x-tdai-session-id: <session-id>
```

实际非密钥标识保存在 `runtime/mcp-scope.json`。测试 user key 保存在 `deploy_config/.admin-key`，不要打印、提交或写进文档。需要粘贴到本机客户端时，在 Mac 上执行：

```bash
pbcopy < /Users/hackintosh/Documents/TencentDBAgentMemory/deploy_config/.admin-key
```

## IDE/Agent 一次配置永久使用

后台隧道只安装一次。每个 IDE 使用其全局/用户级 MCP 配置绑定同一个本地 URL，之后切换 IDE、切换项目或重启客户端都不需要重启隧道。

### ChatGPT/Codex 桌面应用

先让启动 ChatGPT/Codex 的终端环境持有 user key；不要把 key 直接写入 `config.toml`：

```powershell
$env:TDAI_MCP_USER_KEY = '<从安全存储读取的个人 sk-mem key>'
```

在 `~/.codex/config.toml` 添加，Team/Agent/Task 值从 `runtime/mcp-scope.json` 复制：

```toml
[mcp_servers.tencentdb_agent_memory]
url = "http://127.0.0.1:18420/mcp"
bearer_token_env_var = "TDAI_MCP_USER_KEY"
http_headers = {
  "x-tdai-service-id" = "default",
  "x-tdai-team-id" = "<team-id>",
  "x-tdai-agent-id" = "<agent-id>",
  "x-tdai-task-id" = "<task-id>",
  "x-tdai-session-id" = "<client-unique-session-id>"
}
startup_timeout_sec = 20
tool_timeout_sec = 60
enabled = true
default_tools_approval_mode = "writes"
```

首次保存后重启桌面应用并输入 `/mcp`，应看到 `tencentdb_agent_memory` 和 12 个 Tool。ChatGPT 桌面应用、Codex CLI 与 IDE 扩展在同一 Codex Host 上共享 MCP 配置，不要分别重复配置；ChatGPT Web 不读取本机 `config.toml`。

### Cursor

Cursor IDE 和 Cursor CLI 共用用户级 `~/.cursor/mcp.json`。只配置一次远程 HTTP MCP，URL 固定为：

```text
http://127.0.0.1:18420/mcp
```

在用户级配置中写入同一组身份 Header；不要在每个 DreamList 项目下重复创建 `.cursor/mcp.json`。如果当前 Cursor 版本支持 OAuth 或安全的环境变量/Header 引用，优先使用它；否则只把凭据放在用户私有配置中并限制文件权限，禁止提交仓库。

### Zed、VS Code、Claude Code 与 JetBrains

- Zed：使用用户级 `context_servers` 的远程 URL；Zed Agent 与外部 ACP Agent 的配置边界要分别验证。
- VS Code：使用用户配置的 HTTP MCP；在 Remote/Dev Container 中必须写到实际运行 Agent 的远端配置域。
- Claude Code：使用 `--transport http --scope user`，而不是每个项目重复添加。
- JetBrains：在全局 MCP 设置中添加 HTTP 服务，并启用向目标 Agent 传递自定义 MCP。

这些客户端共享稳定 URL，但每个用户、IDE、Agent 和并发任务仍应使用独立 `session_id`，通过相同 `team_id + task_id` 协作。

## Tool 范围

- 只读：查看绑定上下文，搜索/列出 L0、L1，读取 L2、L3。
- 非删除写入：追加 L0，更新 L1，写入已有 L2/L3。
- 不提供删除 Tool；所有读写都强制使用连接绑定的 User、Team、Agent、Task。

## LLM 配置

MemoryCore 与 Proxy 使用 OpenAI 兼容接口：

```text
Base URL: https://api.siliconflow.cn/v1
Model: deepseek-ai/DeepSeek-V4-Flash
```

真实 SiliconFlow API key 仅保存在 `deploy_config/.env`。MCP 的 `sk-mem` user key 与 SiliconFlow API key 是两种不同凭据，不能混用。

## 停止与恢复

停止容器但保留 external named volume：

```bash
cd /Users/hackintosh/Documents/TencentDBAgentMemory/deploy_config
/usr/local/bin/docker compose --env-file .env \
  -f docker-compose.yml -f docker-compose.macos.yml down
```

重新启动时再次运行 `deploy-macos.sh`；脚本会验证卷名、专用 label、就绪标记和
容器实际 mount 类型，并复用现有 Team、Agent、Task 与数据。Docker Desktop
“恢复出厂设置”会删除 VM 内的 volume，因此仍需定期导出离线备份。
