# MCP Agent Integration

## Supported MCP endpoints

| Endpoint | Transport | Responsibility |
| --- | --- | --- |
| `MemoryCore POST /mcp` | Stateless Streamable HTTP | L0–L3 Chat Memory for remote Agents |
| `MemoryKnowledge knowledge-mcp` | stdio | Twelve read-only Wiki/CodeGraph query tools |

~~Previously the repository only had the Knowledge query MCP and MCP Agents could not directly access Chat Memory.~~ MemoryCore now provides a standard Streamable HTTP `/mcp`; both servers can be configured together.

Enable the endpoint only after building and running the current source image:

```bash
TDAI_MCP_ENABLED=true
TDAI_MCP_ALLOWED_ORIGINS=
TDAI_MCP_MAX_RESULT_CHARS=12000
```

Connect with a personal user key and fixed scope headers:

```text
URL: http://<memory-core-host>:8420/mcp
Authorization: Bearer <personal sk-mem user_key>
x-tdai-service-id: default
x-tdai-team-id: <team-id>
x-tdai-agent-id: <agent-id>
x-tdai-session-id: <session-id>    # optional
x-tdai-task-id: <task-id>          # optional
```

The server derives `user_id` from the key and validates active Team membership, Agent ownership, and the optional Task-Agent link. Tool arguments cannot replace identity fields. Use a distinct session header for each Codex/Zed/Agent conversation.

The twelve tools cover bound-context inspection, L0 search/list/append, L1 search/list/update, L2 list/read/update, and L3 read/write. No delete tool is exposed.

For a reverse proxy, forward `POST /mcp` to MemoryCore with HTTP/1.1, disable response and request buffering, preserve the Authorization and `x-tdai-*` headers, and use a long read timeout. Public endpoints should terminate TLS at the proxy.

MCP negotiation and direct L0–L3 reads/writes do not call an LLM. The asynchronous L0→L1→L2→L3 extraction, summarization, deduplication, and persona update pipeline still requires a working MemoryCore LLM API.

Verification:

```bash
cd MemoryCore
npx vitest run src/mcp
npm run build:plugin
```
