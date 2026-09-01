# Agent Memory authentication recovery

The Panel administrator key, MCP client key, Core gateway key, and internal
Memory system key are separate credentials.

- .admin-key is the protected administrator key used by Panel login and the
  configured MCP clients in this deployment.
- MEMORY_CORE_GATEWAY_API_KEY authenticates service-to-service Core requests.
- MEMORY_SYSTEM_USER_KEY is an internal synthetic identity. It must not equal
  .admin-key, because Core deliberately rejects the internal system key on
  public metadata and MCP authentication paths.

If the host .admin-key survives while the Core metadata volume is empty,
init-admin.sh first verifies the stored key and then safely retries
/v3/internal/meta/user/init-admin with the same value. Core permits this only
when its user table is empty, so an existing non-empty identity database is not
overwritten.

Before recovery, back up the complete /data/tdai-memory volume, .admin-key,
.env, docker-compose.yml, config/tdai-gateway.yaml, and the MCP scope file.
After recovery, verify:

1. /v3/meta/auth/verify accepts .admin-key.
2. MCP initialize, tools/list, and agent_memory_get_context succeed.
3. The original User, Team, Agent, and Task identifiers remain unchanged.
4. Conversation, atomic-memory, scenario, and core-profile files still exist.

Never print, commit, or copy the credential values into logs or documentation.
