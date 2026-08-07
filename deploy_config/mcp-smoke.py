#!/usr/bin/env python3
from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
SCOPE_FILE = REPO_ROOT / "runtime" / "mcp-scope.json"
ADMIN_KEY_FILE = SCRIPT_DIR / ".admin-key"
PROTOCOL_VERSION = "2025-03-26"


scope = json.loads(SCOPE_FILE.read_text(encoding="utf-8"))
user_key = ADMIN_KEY_FILE.read_text(encoding="utf-8").strip()
url = str(scope["mcp_url"])
headers = {
    "Authorization": f"Bearer {user_key}",
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "Mcp-Protocol-Version": PROTOCOL_VERSION,
    "x-tdai-service-id": str(scope["service_id"]),
    "x-tdai-team-id": str(scope["team_id"]),
    "x-tdai-agent-id": str(scope["agent_id"]),
    "x-tdai-task-id": str(scope["task_id"]),
    "x-tdai-session-id": str(scope["session_id"]),
}


def decode_response(raw: bytes, content_type: str) -> dict[str, Any]:
    text = raw.decode("utf-8").strip()
    if not text:
        return {}
    if "text/event-stream" in content_type:
        for line in text.splitlines():
            if line.startswith("data:"):
                return json.loads(line[5:].strip())
        raise RuntimeError("MCP response did not contain an SSE data event")
    return json.loads(text)


def rpc(payload: dict[str, Any], *, expect_body: bool = True) -> dict[str, Any]:
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = response.read()
            if not expect_body:
                return {}
            return decode_response(body, response.headers.get("Content-Type", ""))
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"MCP request returned HTTP {error.code}") from error


initialized = rpc({
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
        "protocolVersion": PROTOCOL_VERSION,
        "capabilities": {},
        "clientInfo": {"name": "tdai-macos-smoke", "version": "1.0.0"},
    },
})
if "result" not in initialized:
    raise RuntimeError("MCP initialize did not return a result")

rpc({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}, expect_body=False)

tools_result = rpc({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
tools = tools_result.get("result", {}).get("tools", [])
tool_names = {str(tool.get("name")) for tool in tools}
required = {"agent_memory_get_context", "agent_memory_search_conversations", "agent_memory_add_conversation"}
if len(tools) != 12 or not required.issubset(tool_names):
    raise RuntimeError(f"unexpected MCP tool inventory: count={len(tools)}")

context_result = rpc({
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {"name": "agent_memory_get_context", "arguments": {}},
})
bound = context_result.get("result", {}).get("structuredContent", {}).get("result", {})
for key in ("team_id", "agent_id", "user_id", "task_id"):
    if str(bound.get(key)) != str(scope[key]):
        raise RuntimeError(f"MCP context mismatch for {key}")

print(f"MCP smoke passed: tools={len(tools)} team_id={scope['team_id']} agent_id={scope['agent_id']}")
