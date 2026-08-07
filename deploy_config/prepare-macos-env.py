#!/usr/bin/env python3
from __future__ import annotations

import os
import secrets
import sys
from pathlib import Path


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
TEMPLATE = SCRIPT_DIR / "macos.env.example"
OUTPUT = SCRIPT_DIR / ".env"


if len(sys.argv) != 3:
    raise SystemExit("usage: prepare-macos-env.py <siliconflow-key-file> <mac-lan-ip>")

secret_file = Path(sys.argv[1]).resolve()
mac_lan_ip = sys.argv[2].strip()
if not secret_file.is_file():
    raise SystemExit(f"secret file not found: {secret_file}")
if OUTPUT.exists():
    raise SystemExit(f"refusing to overwrite existing runtime env: {OUTPUT}")

api_key = secret_file.read_text(encoding="utf-8").strip()
if not api_key or "\n" in api_key or "\r" in api_key:
    raise SystemExit("SiliconFlow API key file must contain exactly one non-empty line")
if not mac_lan_ip or any(character.isspace() for character in mac_lan_ip):
    raise SystemExit("mac-lan-ip is invalid")

replacements = {
    "TDAI_DEPLOY_ROOT": str(REPO_ROOT),
    "MEMORY_LLM_API_KEY": api_key,
    "PROXY_UPSTREAM_API_KEY": api_key,
    "MEMORY_HUB_PROXY_PUBLIC_URL": f"http://{mac_lan_ip}:18096",
    "TDAI_CORS_ORIGINS": f"http://{mac_lan_ip}:18125",
    "MEMORY_CORE_GATEWAY_API_KEY": secrets.token_urlsafe(32),
}

lines: list[str] = []
for raw in TEMPLATE.read_text(encoding="utf-8").splitlines():
    if "=" in raw and not raw.lstrip().startswith("#"):
        key = raw.split("=", 1)[0]
        if key in replacements:
            raw = f"{key}={replacements[key]}"
    lines.append(raw)

temp = OUTPUT.with_name(f"{OUTPUT.name}.tmp-{os.getpid()}")
try:
    temp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(temp, 0o600)
    os.replace(temp, OUTPUT)
    os.chmod(OUTPUT, 0o600)
    secret_file.unlink()
finally:
    if temp.exists():
        temp.unlink()

print(f"runtime env created at {OUTPUT}; secret values omitted")
