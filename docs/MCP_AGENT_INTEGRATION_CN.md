# MCP Agent 接入指南

## 当前支持范围

| MCP 入口 | Transport | 职责 |
| --- | --- | --- |
| `MemoryCore POST /mcp` | Streamable HTTP、无状态 | L0–L3 Chat Memory，面向远程 Agent |
| `MemoryKnowledge knowledge-mcp` | stdio | Wiki/CodeGraph 的 12 个只读查询工具 |

~~仓库过去只有 Knowledge 查询 MCP，不能让 MCP Agent 直接读写 Chat Memory。~~ 现在 MemoryCore 提供标准 Streamable HTTP `/mcp`，两套 Server 可同时配置。

## 启用

`/mcp` 默认关闭。构建并运行当前源码镜像后设置：

```bash
TDAI_MCP_ENABLED=true
TDAI_MCP_ALLOWED_ORIGINS=
TDAI_MCP_MAX_RESULT_CHARS=12000
```

原生 MCP 客户端通常不发送 `Origin`，此时空白名单可用。浏览器客户端发送 `Origin` 时，必须把精确 Origin 加入 `TDAI_MCP_ALLOWED_ORIGINS`，多个值用逗号分隔。

## 连接身份

每个 MCP 配置固定绑定一个 User、Team 和 Agent：

```text
URL: http://<memory-core-host>:8420/mcp
Authorization: Bearer <个人 sk-mem user_key>
x-tdai-service-id: default
x-tdai-team-id: <team-id>
x-tdai-agent-id: <agent-id>
x-tdai-session-id: <session-id>    # 可选
x-tdai-task-id: <task-id>          # 可选
```

服务端从 `user_key` 解析 `user_id`，并校验：

1. 用户有效且是 Team 活跃成员。
2. Agent 有效且属于该 Team。
3. 提供 Task 时，Task 属于该 Team，Agent 已绑定到 Task。

工具参数不接受 `team_id`、`agent_id`、`user_id` 或 `task_id`，因此 Agent 不能在调用时扩大权限范围。不要把 `user_key` 放进仓库、URL、日志或聊天内容。

一个通用 HTTP MCP 客户端配置的逻辑结构如下，具体字段名按客户端文档调整：

```json
{
  "name": "dreamlist-agent-memory",
  "transport": "streamable-http",
  "url": "https://memory.example.com/mcp",
  "headers": {
    "Authorization": "Bearer <sk-mem-user-key>",
    "x-tdai-service-id": "default",
    "x-tdai-team-id": "<team-id>",
    "x-tdai-agent-id": "<agent-id>",
    "x-tdai-session-id": "<session-id>",
    "x-tdai-task-id": "<task-id>"
  }
}
```

不同 Codex/Zed/Agent 会话应使用不同 `x-tdai-session-id`；同一 Agent 的 L1/L2/L3 仍可跨 Session 召回。

## 工具

| 工具 | 层 | 行为 |
| --- | --- | --- |
| `agent_memory_get_context` | 身份 | 查看当前绑定，不返回密钥 |
| `agent_memory_search_conversations` | L0 | 搜索对话 |
| `agent_memory_list_conversations` | L0 | 列出当前 Session；显式 `all_sessions=true` 才跨 Session |
| `agent_memory_add_conversation` | L0 | 追加 user/assistant 消息 |
| `agent_memory_search_atomic` | L1 | 跨 Session 搜索原子记忆 |
| `agent_memory_list_atomic` | L1 | 列出原子记忆 |
| `agent_memory_update_atomic` | L1 | 更新已有原子记忆 |
| `agent_memory_list_scenarios` | L2 | 列出场景文件 |
| `agent_memory_read_scenario` | L2 | 读取场景文件 |
| `agent_memory_write_scenario` | L2 | 更新已有场景文件 |
| `agent_memory_read_core` | L3 | 读取核心画像 |
| `agent_memory_write_core` | L3 | 写入核心画像 |

第一版不暴露任何删除工具。L1 原子记忆通常由异步抽取链路从 L0 生成；MCP 只提供已有 L1 的更新。

`agent_memory_add_conversation.messages[].id` 可选，但需要重试的客户端应始终提供稳定 ID。
MemoryCore 会原样校验并传递该 ID 到 L0 写入层，使相同请求的网络重试保持幂等；旧版无 ID
离线队列不可直接批量重放，应先归档或经审核转换。ID 长度为 1–128 字符，只允许英文字母、
数字、点、下划线和连字符（`[A-Za-z0-9._-]`）。Hook 生成 ID 时还应组合事件标识、隔离域、
角色、分块序号和正文 SHA-256，避免客户端复用事件标识时把不同正文错误合并。

## Nginx 反向代理

MemoryCore 可继续只监听内网/回环地址，由 Nginx 单独暴露 `/mcp`：

```nginx
location = /mcp {
    proxy_pass http://127.0.0.1:18420/mcp;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;

    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header x-tdai-service-id $http_x_tdai_service_id;
    proxy_set_header x-tdai-team-id $http_x_tdai_team_id;
    proxy_set_header x-tdai-agent-id $http_x_tdai_agent_id;
    proxy_set_header x-tdai-session-id $http_x_tdai_session_id;
    proxy_set_header x-tdai-task-id $http_x_tdai_task_id;
    proxy_set_header Mcp-Protocol-Version $http_mcp_protocol_version;
}
```

公网链路应在 Nginx 终止 TLS；可信 VPN 内可以按现有网络策略使用 HTTP。不要关闭上游证书校验，也不要把 `user_key` 改写成查询参数。

## 是否依赖 LLM

MCP 握手、L0 写入和 L0–L3 读取本身不需要调用 LLM。L0 自动提炼成 L1、L2、L3，以及内容归纳、去重和画像更新需要 MemoryCore 配置可用的 LLM API；没有 LLM 时 MCP 仍能读写原始对话，但自动沉淀链路不会完整运行。

## 验证

源码验证命令：

```bash
cd MemoryCore
npx vitest run src/mcp
npm run build:plugin
```

协议测试会启动真实 Streamable HTTP Server/Client，完成 initialize、tools/list 和 tools/call，并验证未授权 Origin 拒绝及隔离 ID 无法覆盖。
