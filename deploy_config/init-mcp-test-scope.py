#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
ENV_FILE = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else SCRIPT_DIR / ".env"
ADMIN_KEY_FILE = SCRIPT_DIR / ".admin-key"
SCOPE_FILE = REPO_ROOT / "runtime" / "mcp-scope.json"


def load_env(path: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        result[key.strip()] = value.strip()
    return result


ENV = load_env(ENV_FILE)
PORT = ENV.get("MEMORY_CORE_PORT", "18420")
BASE_URL = f"http://127.0.0.1:{PORT}"
GATEWAY_KEY = ENV.get("MEMORY_CORE_GATEWAY_API_KEY", "")
USER_KEY = ADMIN_KEY_FILE.read_text(encoding="utf-8").strip()


def post(path: str, payload: dict[str, Any], *, user_key: str | None = None) -> Any:
    headers = {
        "Content-Type": "application/json",
        "x-tdai-service-id": "default",
    }
    if GATEWAY_KEY:
        headers["Authorization"] = f"Bearer {GATEWAY_KEY}"
    if user_key:
        headers["x-tdai-user-key"] = user_key
    request = urllib.request.Request(
        f"{BASE_URL}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            envelope = json.load(response)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{path} returned HTTP {error.code}") from error
    if envelope.get("code") != 0:
        raise RuntimeError(f"{path} failed: {envelope.get('message', 'unknown error')}")
    return envelope.get("data")


verified = post("/v3/meta/auth/verify", {"user_key": USER_KEY})
if verified.get("valid") is not True or not verified.get("user", {}).get("user_id"):
    raise RuntimeError("admin user key verification failed")
user_id = str(verified["user"]["user_id"])

team_name = "Mac MCP Test Team"
team_page = post(
    "/v3/meta/team/list",
    {"user_id": user_id, "name": team_name, "limit": 100, "offset": 0},
    user_key=USER_KEY,
)
team = next((item for item in team_page.get("items", []) if item.get("name") == team_name), None)
if team is None:
    team = post(
        "/v3/meta/team/create",
        {
            "name": team_name,
            "owner_user_id": user_id,
            "description": "Local macOS Docker Compose MCP validation scope.",
        },
        user_key=USER_KEY,
    )
team_id = str(team["team_id"])

agent_name = "Mac MCP Test Agent"
agent_page = post(
    "/v3/meta/agent/list",
    {"team_id": team_id, "owner_user_id": user_id, "status": "active", "limit": 100, "offset": 0},
    user_key=USER_KEY,
)
agent = next((item for item in agent_page.get("items", []) if item.get("name") == agent_name), None)
if agent is None:
    agent = post(
        "/v3/meta/agent/create",
        {
            "team_id": team_id,
            "owner_user_id": user_id,
            "name": agent_name,
            "description": "Agent used only for local MCP integration tests.",
            "prompt": "Use Agent Memory tools for the current Team and Task scope.",
            "visibility": "team",
        },
        user_key=USER_KEY,
    )
agent_id = str(agent["agent_id"])

task_title = "Mac MCP Integration Test"
task_page = post(
    "/v3/meta/task/list",
    {"team_id": team_id, "creator_user_id": user_id, "limit": 100, "offset": 0},
    user_key=USER_KEY,
)
task = next((item for item in task_page.get("items", []) if item.get("title") == task_title), None)
if task is None:
    task = post(
        "/v3/meta/task/create",
        {
            "team_id": team_id,
            "creator_user_id": user_id,
            "title": task_title,
            "description": "Task scope for Streamable HTTP MCP validation.",
            "source_type": "manual",
        },
        user_key=USER_KEY,
    )
task_id = str(task["task_id"])

links = post(
    "/v3/meta/task-agent/list",
    {"task_id": task_id, "limit": 100, "offset": 0},
    user_key=USER_KEY,
)
if not any(item.get("agent_id") == agent_id and item.get("status") == "active" for item in links.get("items", [])):
    post(
        "/v3/meta/task-agent/link",
        {"task_id": task_id, "agent_id": agent_id, "role_in_task": "memory"},
        user_key=USER_KEY,
    )

scope = {
    "mcp_url": ENV.get("MCP_PUBLIC_URL", f"http://127.0.0.1:{PORT}/mcp"),
    "service_id": "default",
    "user_id": user_id,
    "team_id": team_id,
    "agent_id": agent_id,
    "task_id": task_id,
    "session_id": "mac-mcp-smoke",
    "user_key_file": str(ADMIN_KEY_FILE),
}
SCOPE_FILE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
SCOPE_FILE.write_text(json.dumps(scope, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
os.chmod(SCOPE_FILE, 0o600)

print(f"MCP scope ready: user_id={user_id} team_id={team_id} agent_id={agent_id} task_id={task_id}")
