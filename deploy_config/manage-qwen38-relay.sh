#!/bin/sh
set -eu

label=com.tencentdb-agent-memory.qwen38-relay
user_id=$(id -u)
domain=gui/$user_id
project_root=/Users/hackintosh/Documents/TencentDBAgentMemory
source_plist=$project_root/deploy_config/launchd/$label.plist
source_relay=$project_root/deploy_config/qwen38-tcp-relay.py
installed_plist=/Users/hackintosh/Library/LaunchAgents/$label.plist
installed_root="/Users/hackintosh/Library/Application Support/TencentDBAgentMemory"
installed_relay=$installed_root/qwen38-tcp-relay.py
log_root=/Users/hackintosh/Library/Logs/TencentDBAgentMemory
listen_port=18080

wait_for_health() {
    attempt=0
    while [ "$attempt" -lt 20 ]; do
        if curl -fsS --max-time 3 http://127.0.0.1:$listen_port/health >/dev/null; then
            return 0
        fi
        attempt=$((attempt + 1))
        sleep 1
    done
    return 1
}

status() {
    launchctl print "$domain/$label" >/dev/null
    wait_for_health
    model_id=$(curl -fsS --max-time 5 http://127.0.0.1:$listen_port/v1/models \
        | sed -n 's/.*"id":"\([^"]*\)".*/\1/p' | head -1)
    printf 'RELAY_LABEL=%s\n' "$label"
    printf 'RELAY_URL=http://127.0.0.1:%s/v1\n' "$listen_port"
    printf 'RELAY_HEALTH=ok\n'
    printf 'RELAY_MODEL=%s\n' "$model_id"
}

install_job() {
    mkdir -p /Users/hackintosh/Library/LaunchAgents "$installed_root" "$log_root"
    if launchctl print "$domain/$label" >/dev/null 2>&1; then
        launchctl bootout "$domain/$label"
        sleep 1
    fi
    if lsof -nP -iTCP:$listen_port -sTCP:LISTEN >/dev/null 2>&1; then
        echo "Port $listen_port is owned by an unrelated listener" >&2
        exit 42
    fi
    cp -p "$source_relay" "$installed_relay"
    chmod 700 "$installed_relay"
    cp -p "$source_plist" "$installed_plist"
    chmod 600 "$installed_plist"
    launchctl bootstrap "$domain" "$installed_plist"
    launchctl enable "$domain/$label"
    launchctl kickstart -k "$domain/$label"
    status
}

case "${1:-}" in
    install)
        install_job
        ;;
    status)
        status
        ;;
    repair)
        install_job
        ;;
    uninstall)
        launchctl bootout "$domain/$label" 2>/dev/null || true
        rm -f "$installed_plist"
        rm -f "$installed_relay"
        echo "RELAY_UNINSTALLED=$label"
        ;;
    *)
        echo "usage: $0 install|status|repair|uninstall" >&2
        exit 2
        ;;
esac
