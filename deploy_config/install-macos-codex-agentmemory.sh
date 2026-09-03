#!/usr/bin/env bash

set -euo pipefail

TEAM_ID="team-k64i575m8t"
EXPECTED_USER_ID="usr-k7lw8yfic7"
HUB_URL="${TDAI_MEMORY_HUB_URL:-}"
SERVICE_ID="${TDAI_MEMORY_SERVICE_ID:-default}"
AGENT_NAME="DreamList Codex macOS - ${EXPECTED_USER_ID}"
PROJECT_ROOT_INPUT="${1:-${TDAI_MEMORY_PROJECT_ROOT:-$PWD}}"

info() {
  printf '[agentmemory] %s\n' "$*"
}

fail() {
  printf '[agentmemory] ERROR: %s\n' "$*" >&2
  exit 1
}

if [ "$#" -gt 1 ]; then
  fail "usage: $0 [/absolute/path/to/dreamlistProject]"
fi

NODE_BIN="$(command -v node || true)"
[ -n "$NODE_BIN" ] || fail "Node.js 18 or newer is required"
NODE_MAJOR="$($NODE_BIN -p 'Number(process.versions.node.split(".")[0])')"
[ "$NODE_MAJOR" -ge 18 ] || fail "Node.js 18 or newer is required (found $($NODE_BIN --version))"

[ -d "$PROJECT_ROOT_INPUT" ] || fail "project root does not exist: $PROJECT_ROOT_INPUT"
PROJECT_ROOT="$($NODE_BIN -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "$PROJECT_ROOT_INPUT")"
HOME_ROOT="$($NODE_BIN -e 'console.log(require("node:fs").realpathSync(process.argv[1]))' "$HOME")"

[ "$PROJECT_ROOT" != "/" ] || fail "refusing to allow the filesystem root"
[ "$PROJECT_ROOT" != "$HOME_ROOT" ] || fail "refusing to allow the entire home directory"

ROOT_NAME="$(basename "$PROJECT_ROOT" | tr '[:upper:]' '[:lower:]')"
case "$ROOT_NAME" in
  dreamlistproject|dreamlistporject) ;;
  *)
    fail "the allowed root must be the DreamList aggregate directory named dreamlistProject (or the existing dreamlistPorject spelling), not: $PROJECT_ROOT"
    ;;
esac

case "$HUB_URL" in
  http://*|https://*) ;;
  '') fail "TDAI_MEMORY_HUB_URL is required" ;;
  *) fail "TDAI_MEMORY_HUB_URL must start with http:// or https://" ;;
esac
HUB_URL="${HUB_URL%/}"

MEMORY_KEY="${TDAI_MEMORY_USER_KEY:-}"
if [ -z "$MEMORY_KEY" ]; then
  [ -r /dev/tty ] || fail "a terminal is required for the hidden user-key prompt"
  printf 'Paste the Agentmemory user key for %s (input hidden): ' "$EXPECTED_USER_ID" >/dev/tty
  IFS= read -r -s MEMORY_KEY </dev/tty
  printf '\n' >/dev/tty
fi
case "$MEMORY_KEY" in
  sk-mem-*) ;;
  *) fail "the supplied credential is not an sk-mem user key" ;;
esac

umask 077
TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/dreamlist-agentmemory.XXXXXX")"
cleanup() {
  rm -rf "$TEMP_DIR"
}
trap cleanup EXIT HUP INT TERM

TEMP_KEY_FILE="$TEMP_DIR/user-key"
printf '%s' "$MEMORY_KEY" >"$TEMP_KEY_FILE"
chmod 600 "$TEMP_KEY_FILE"
unset MEMORY_KEY TDAI_MEMORY_USER_KEY || true

AGENTMEMORY_DIR="$HOME/.agentmemory"
CODEX_DIR="$HOME/.codex"
HOOK_DIR="$CODEX_DIR/hooks"
KEY_FILE="$AGENTMEMORY_DIR/tencentdb-user-key"
CONFIG_FILE="$AGENTMEMORY_DIR/tencentdb-sync.json"
QUEUE_DIR="$AGENTMEMORY_DIR/tencentdb-queue"
TRANSCRIPT_STATE_DIR="$AGENTMEMORY_DIR/tencentdb-transcript-state"
HOOK_FILE="$HOOK_DIR/dreamlist-agentmemory-observe.mjs"
HOOK_WRAPPER="$HOOK_DIR/dreamlist-agentmemory-observe.sh"
HOOKS_JSON="$CODEX_DIR/hooks.json"

mkdir -p "$AGENTMEMORY_DIR" "$QUEUE_DIR/quarantine" "$TRANSCRIPT_STATE_DIR" "$HOOK_DIR"
chmod 700 "$AGENTMEMORY_DIR" "$QUEUE_DIR" "$QUEUE_DIR/quarantine" "$TRANSCRIPT_STATE_DIR" "$CODEX_DIR" "$HOOK_DIR"

BOOTSTRAP_JS="$TEMP_DIR/bootstrap.mjs"
cat >"$BOOTSTRAP_JS" <<'BOOTSTRAP_JS'
import fs from 'node:fs';
import path from 'node:path';

class HubError extends Error {
  constructor(message, status = 0, code = 0) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function safeMessage(value) {
  return String(value || 'request failed')
    .replace(/\bsk-(?:or-v1-)?[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]')
    .slice(0, 240);
}

const mode = process.argv[2];

async function post(hubUrl, serviceId, userKey, route, body, authenticated = true) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const headers = {
      'Content-Type': 'application/json',
      'X-Tdai-Service-Id': serviceId,
    };
    if (authenticated) headers['X-Tdai-User-Key'] = userKey;
    const response = await fetch(`${hubUrl}/api/v1/meta/${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let envelope = null;
    try { envelope = JSON.parse(text); } catch {}
    if (!response.ok || !envelope || envelope.code !== 0) {
      throw new HubError(
        `${route}: HTTP ${response.status}, code ${Number(envelope?.code || 0)}, ${safeMessage(envelope?.message || response.statusText)}`,
        response.status,
        Number(envelope?.code || 0),
      );
    }
    return envelope.data;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyIdentity(hubUrl, serviceId, userKey, expectedUserId) {
  const auth = await post(hubUrl, serviceId, userKey, 'auth/verify', { user_key: userKey }, false);
  const actualUserId = String(auth?.user?.user_id || '');
  if (auth?.valid !== true || actualUserId !== expectedUserId) {
    throw new Error(`user-key identity mismatch: expected ${expectedUserId}, got ${actualUserId || 'invalid'}`);
  }
  return actualUserId;
}

async function listOwnedAgents(hubUrl, serviceId, userKey, teamId, userId) {
  const agents = [];
  let offset = 0;
  for (;;) {
    const page = await post(hubUrl, serviceId, userKey, 'agent/list', {
      team_id: teamId,
      owner_user_id: userId,
      status: 'active',
      limit: 100,
      offset,
    });
    const items = Array.isArray(page?.items) ? page.items : [];
    agents.push(...items);
    offset += items.length;
    if (items.length === 0 || offset >= Number(page?.total || 0)) break;
  }
  return agents.filter((item) => item?.owner_user_id === userId && item?.team_id === teamId);
}

async function shareAsset(hubUrl, serviceId, userKey, teamId, agentId) {
  const assetId = `chat_memory-${teamId}-${agentId}`;
  let lastError = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await post(hubUrl, serviceId, userKey, 'asset/update', {
        asset_id: assetId,
        visibility: 'team',
      });
      const asset = await post(hubUrl, serviceId, userKey, 'asset/get', { asset_id: assetId });
      if (asset?.visibility !== 'team') throw new Error('chat-memory asset visibility is not team');
      return { assetId, visibility: asset.visibility };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastError || new Error('unable to share chat-memory asset');
}

if (mode === 'setup') {
  const [hubUrl, serviceId, teamId, expectedUserId, agentName, projectRoot, tempKeyFile, keyFile, configFile, queueDir, transcriptStateDir] = process.argv.slice(3);
  const userKey = fs.readFileSync(tempKeyFile, 'utf8').trim();
  const userId = await verifyIdentity(hubUrl, serviceId, userKey, expectedUserId);

  const member = await post(hubUrl, serviceId, userKey, 'team-member/get', {
    team_id: teamId,
    user_id: userId,
  });
  if (!member || member.user_id !== userId || member.team_id !== teamId || member.status === 'inactive') {
    throw new Error(`user ${userId} is not an active member of team ${teamId}`);
  }

  const existing = (await listOwnedAgents(hubUrl, serviceId, userKey, teamId, userId))
    .find((item) => item.name === agentName);
  const agent = existing || await post(hubUrl, serviceId, userKey, 'agent/create', {
    team_id: teamId,
    owner_user_id: userId,
    name: agentName,
    description: 'Codex conversation memory for the DreamList project on macOS.',
    prompt: 'Use only for DreamList team session sharing.',
    visibility: 'team',
  });
  if (!agent?.agent_id || agent.owner_user_id !== userId || agent.team_id !== teamId) {
    throw new Error('created or reused agent failed ownership validation');
  }

  fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(queueDir, 'quarantine'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(transcriptStateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, `${userKey}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);

  const config = {
    version: 1,
    hubUrl,
    serviceId,
    userId,
    teamId,
    agentId: agent.agent_id,
    allowedRoots: [projectRoot],
    userKeyFile: keyFile,
    queueDir,
    transcriptStateDir,
    maxFlushPerRun: 100,
    captureProcessMessages: true,
    captureToolEvents: true,
    maxVisibleMessageChars: 32768,
    maxToolEventChars: 32768,
  };
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(configFile, 0o600);

  let assetShared = false;
  try {
    await shareAsset(hubUrl, serviceId, userKey, teamId, agent.agent_id);
    assetShared = true;
  } catch {}

  process.stdout.write(JSON.stringify({
    user_id: userId,
    team_id: teamId,
    agent_id: agent.agent_id,
    agent_reused: Boolean(existing),
    asset_shared: assetShared,
  }));
} else if (mode === 'share') {
  const [configFile] = process.argv.slice(3);
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  const userKey = fs.readFileSync(config.userKeyFile, 'utf8').trim();
  await verifyIdentity(config.hubUrl, config.serviceId, userKey, config.userId);
  const shared = await shareAsset(config.hubUrl, config.serviceId, userKey, config.teamId, config.agentId);
  process.stdout.write(JSON.stringify({
    asset_id: shared.assetId,
    visibility: shared.visibility,
  }));
} else {
  throw new Error('unsupported bootstrap mode');
}
BOOTSTRAP_JS

HOOK_SOURCE="$TEMP_DIR/dreamlist-agentmemory-observe.mjs"
cat >"$HOOK_SOURCE" <<'HOOK_JS'
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CURRENT_FILE = fileURLToPath(import.meta.url);
const CONFIG_FILE = process.env.TDAI_MEMORY_SYNC_CONFIG || path.join(os.homedir(), '.agentmemory', 'tencentdb-sync.json');
const MESSAGE_CONTENT_LIMIT = 8000;
const MESSAGE_BODY_CHUNK = 7600;
const MAX_TRANSCRIPT_READ_BYTES = 16 * 1024 * 1024;
const AGENTMEMORY_TOOL_PREFIX = 'mcp__tencentdb_agent_memory__';
const AGENTMEMORY_EXEC_WRAPPERS = new Set(['functions.exec', 'functions.exec_command']);
const MESSAGE_ID_PREFIX = 'codex-hook-';

function boundedNumber(value, fallback, minimum, maximum) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(parsed)));
}

async function loadConfig() {
  const raw = await fs.readFile(CONFIG_FILE, 'utf8').catch(() => '{}');
  let fileConfig = {};
  try { fileConfig = JSON.parse(raw); } catch {}
  const userKeyFile = fileConfig.userKeyFile || path.join(os.homedir(), '.agentmemory', 'tencentdb-user-key');
  const userKey = await fs.readFile(userKeyFile, 'utf8').then((value) => value.trim()).catch(() => '');
  return {
    hubUrl: String(fileConfig.hubUrl || '').replace(/\/+$/, ''),
    serviceId: String(fileConfig.serviceId || '').trim(),
    userId: String(fileConfig.userId || '').trim(),
    teamId: String(fileConfig.teamId || '').trim(),
    agentId: String(fileConfig.agentId || '').trim(),
    allowedRoots: Array.isArray(fileConfig.allowedRoots) ? fileConfig.allowedRoots.filter((item) => typeof item === 'string') : [],
    userKey,
    queueDir: String(fileConfig.queueDir || path.join(os.homedir(), '.agentmemory', 'tencentdb-queue')),
    transcriptStateDir: String(fileConfig.transcriptStateDir || path.join(os.homedir(), '.agentmemory', 'tencentdb-transcript-state')),
    maxFlushPerRun: Number(fileConfig.maxFlushPerRun || 100),
    captureProcessMessages: fileConfig.captureProcessMessages !== false,
    captureToolEvents: fileConfig.captureToolEvents !== false,
    maxVisibleMessageChars: boundedNumber(fileConfig.maxVisibleMessageChars, 32768, 8000, 131072),
    maxToolEventChars: boundedNumber(fileConfig.maxToolEventChars, 32768, 8000, 131072),
  };
}

const CONFIG = await loadConfig();
const QUARANTINE_DIR = path.join(CONFIG.queueDir, 'quarantine');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function firstString(...values) {
  return values.find((value) => typeof value === 'string' && value.length > 0) || '';
}

const SENSITIVE_KEY = /(?:^|[_-])(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|pwd|secret|client-secret|access-token|refresh-token|api-key|apikey|private-key|token|credential)(?:$|[_-])/i;

function redactString(value) {
  return String(value)
    .replace(/\bhf_[A-Za-z0-9]{20,}\b/g, 'hf_[REDACTED]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, 'gh_[REDACTED]')
    .replace(/\bsk-(?:or-v1-)?[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]')
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, 'AKIA[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, 'Bearer [REDACTED]')
    .replace(/((?:access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|password|secret|cookie)\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2')
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, '[PRIVATE KEY REDACTED]');
}

function sanitize(value, depth = 0) {
  if (depth > 12) return '[TRUNCATED]';
  if (typeof value === 'string') return redactString(value).slice(0, 131072);
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) ? '[REDACTED]' : sanitize(item, depth + 1),
    ]));
  }
  return value;
}

function containsAgentMemoryToolMarker(value, depth = 0) {
  if (depth > 12) return false;
  if (typeof value === 'string') {
    return value.toLowerCase().includes(AGENTMEMORY_TOOL_PREFIX);
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsAgentMemoryToolMarker(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, item]) => (
      containsAgentMemoryToolMarker(key, depth + 1)
      || containsAgentMemoryToolMarker(item, depth + 1)
    ));
  }
  return false;
}

function isAgentMemorySelfToolEvent(input) {
  const toolName = firstString(input.tool_name, input.toolName).trim().toLowerCase();
  if (toolName.startsWith(AGENTMEMORY_TOOL_PREFIX)) return true;
  if (!AGENTMEMORY_EXEC_WRAPPERS.has(toolName)) return false;
  return containsAgentMemoryToolMarker(input.tool_input)
    || containsAgentMemoryToolMarker(input.tool_response);
}

function stableSerialize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined).map((key) => (
    `${JSON.stringify(key)}:${stableSerialize(value[key])}`
  )).join(',')}}`;
}

function sha256(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function renderValue(value, limit) {
  let rendered = '';
  try {
    rendered = typeof value === 'string'
      ? redactString(value)
      : JSON.stringify(sanitize(value), null, 2);
  } catch {
    rendered = '[UNSERIALIZABLE]';
  }
  if (rendered.length <= limit) return rendered;
  return `${rendered.slice(0, limit)}\n[TRUNCATED after ${limit} characters]`;
}

function validTimestamp(value) {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return '';
}

function chunkMessage(role, label, rawText, timestamp, maximumSourceChars) {
  const clean = redactString(rawText).trim();
  if (!clean) return [];
  const bounded = clean.length <= maximumSourceChars
    ? clean
    : `${clean.slice(0, maximumSourceChars)}\n[TRUNCATED after ${maximumSourceChars} characters]`;
  const total = Math.max(1, Math.ceil(bounded.length / MESSAGE_BODY_CHUNK));
  const messages = [];
  for (let index = 0; index < total; index += 1) {
    const part = bounded.slice(index * MESSAGE_BODY_CHUNK, (index + 1) * MESSAGE_BODY_CHUNK);
    const partLabel = total > 1 ? `${label} (${index + 1}/${total})` : label;
    const eventTime = timestamp || 'unavailable';
    const content = `${partLabel}\nevent_time: ${eventTime}\n${part}`.slice(0, MESSAGE_CONTENT_LIMIT);
    messages.push({ role, content, ...(timestamp ? { ts: timestamp } : {}) });
  }
  return messages;
}

function normalizeForCompare(value) {
  const normalized = path.normalize(value).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function canonicalPath(value) {
  const absolute = path.resolve(String(value || ''));
  try { return await fs.realpath(absolute); } catch { return absolute; }
}

async function isAllowedWorkspace(candidate) {
  if (!candidate || CONFIG.allowedRoots.length !== 1) return false;
  const canonicalCandidate = normalizeForCompare(await canonicalPath(candidate));
  const canonicalRoot = normalizeForCompare(await canonicalPath(CONFIG.allowedRoots[0]));
  return canonicalCandidate === canonicalRoot || canonicalCandidate.startsWith(`${canonicalRoot}${path.sep}`);
}

function getEventName(input) {
  return firstString(input.hook_event_name, input.event_name, input.eventName, input.event, input.name);
}

function getWorkspaceRoot(input) {
  const roots = input.workspace_roots || input.workspaceRoots || input.roots;
  if (Array.isArray(roots) && typeof roots[0] === 'string') return roots[0];
  return firstString(input.workspace_root, input.workspaceRoot, input.project_root, input.projectRoot, input.cwd);
}

function rawSessionId(input) {
  return firstString(input.session_id, input.sessionId, input.conversation_id, input.conversationId, input.turn_id, input.turnId);
}

function safeSessionId(value) {
  return `codex:${String(value).replace(/\|/g, '_')}`;
}

function stableHookEventIdentity(input, event) {
  const explicitEventId = firstString(input.hook_event_id, input.hookEventId, input.event_id, input.eventId);
  if (explicitEventId) return `event:${explicitEventId}`;

  const toolUseId = firstString(input.tool_use_id, input.toolUseId);
  if (event === 'PostToolUse' && toolUseId) return `tool:${toolUseId}`;

  const generationId = firstString(
    input.generation_id,
    input.generationId,
    input.request_id,
    input.requestId,
    input.message_id,
    input.messageId,
    input.response_id,
    input.responseId,
    input.turn_id,
    input.turnId,
  );
  if (generationId) return `generation:${generationId}`;

  const eventTime = firstString(input.event_time, input.eventTime, input.timestamp, input.created_at, input.createdAt);
  if (!eventTime) {
    // There is no safe way to distinguish a hook retry from a later legitimate
    // identical prompt without an event/generation id. Prefer at-least-once
    // capture over collapsing user data; queued HTTP retries reuse the already
    // serialized body and therefore retain this id.
    return `nonce:${randomUUID()}`;
  }
  const semanticInput = event === 'PostToolUse'
    ? {
        tool_name: firstString(input.tool_name, input.toolName),
        tool_input: input.tool_input,
        tool_response: input.tool_response,
        event_time: eventTime,
      }
    : {
        prompt: firstString(input.prompt, input.user_prompt, input.userPrompt),
        message: firstString(input.last_assistant_message, input.lastAssistantMessage, input.message),
        transcript_path: firstString(input.transcript_path, input.transcriptPath),
        event_time: eventTime,
      };
  return `semantic:${sha256(stableSerialize(sanitize(semanticInput)))}`;
}

function attachStableMessageIds(input, event, sessionId, messages) {
  const eventIdentity = stableHookEventIdentity(input, event);
  const stableSessionId = safeSessionId(sessionId);
  return messages.map((message, index) => ({
    id: `${MESSAGE_ID_PREFIX}${sha256(stableSerialize({
      version: 2,
      session_id: stableSessionId,
      event,
      event_identity: eventIdentity,
      role: message.role,
      index,
      content_sha256: sha256(message.content),
    })).slice(0, 40)}`,
    ...message,
  }));
}

function payloadsForMessages(sessionId, messages) {
  const payloads = [];
  for (let offset = 0; offset < messages.length; offset += 100) {
    payloads.push({
      team_id: CONFIG.teamId,
      agent_id: CONFIG.agentId,
      session_id: safeSessionId(sessionId),
      messages: messages.slice(offset, offset + 100),
    });
  }
  return payloads;
}

function userPromptMessages(input) {
  const content = firstString(input.prompt, input.user_prompt, input.userPrompt, input.message);
  const timestamp = validTimestamp(firstString(input.event_time, input.eventTime, input.timestamp, input.created_at, input.createdAt));
  return chunkMessage('user', '[用户消息]', content, timestamp, CONFIG.maxVisibleMessageChars);
}

function toolProcessMessages(input) {
  if (!CONFIG.captureToolEvents) return [];
  if (isAgentMemorySelfToolEvent(input)) return [];
  const toolName = firstString(input.tool_name, input.toolName, 'unknown');
  const toolUseId = firstString(input.tool_use_id, input.toolUseId, 'unknown');
  const turnId = firstString(input.turn_id, input.turnId, 'unknown');
  const body = [
    `turn_id: ${redactString(turnId)}`,
    `tool_name: ${redactString(toolName)}`,
    `tool_use_id: ${redactString(toolUseId)}`,
    'input:',
    renderValue(input.tool_input, CONFIG.maxToolEventChars),
    'response:',
    renderValue(input.tool_response, CONFIG.maxToolEventChars),
  ].join('\n');
  const timestamp = validTimestamp(firstString(input.event_time, input.eventTime, input.timestamp, input.created_at, input.createdAt));
  return chunkMessage('assistant', '[Codex 工具过程]', body, timestamp, CONFIG.maxToolEventChars * 2);
}

function transcriptStateFile(sessionId) {
  const digest = createHash('sha256').update(String(sessionId)).digest('hex');
  return path.join(CONFIG.transcriptStateDir, `${digest}.json`);
}

async function readTranscriptState(sessionId, transcriptPath, stat) {
  const stateFile = transcriptStateFile(sessionId);
  const raw = await fs.readFile(stateFile, 'utf8').catch(() => '');
  let state = {};
  try { state = JSON.parse(raw); } catch {}
  const fingerprint = `${stat.dev}:${stat.ino}`;
  const valid = state.transcriptPath === transcriptPath
    && state.fingerprint === fingerprint
    && Number.isInteger(state.offset)
    && state.offset >= 0
    && state.offset <= stat.size;
  return {
    stateFile,
    fingerprint,
    offset: valid ? state.offset : 0,
    lastFinalHash: valid && typeof state.lastFinalHash === 'string' ? state.lastFinalHash : '',
  };
}

function extractTranscriptText(payload) {
  if (!Array.isArray(payload?.content)) return '';
  return payload.content
    .filter((item) => item && (item.type === 'output_text' || item.type === 'text'))
    .map((item) => firstString(item.text, item.output_text))
    .filter(Boolean)
    .join('\n');
}

function transcriptAssistantMessages(entries, fallbackEntries) {
  const source = entries.length > 0 ? entries : fallbackEntries;
  const messages = [];
  for (const entry of source) {
    const phase = entry.phase === 'final_answer' ? 'final_answer' : 'commentary';
    const label = phase === 'final_answer' ? '[Codex 最终结论]' : '[Codex 过程消息/阶段结论]';
    messages.push(...chunkMessage(
      'assistant',
      label,
      entry.text,
      validTimestamp(entry.timestamp),
      CONFIG.maxVisibleMessageChars,
    ));
  }
  return messages;
}

async function harvestTranscript(input) {
  if (!CONFIG.captureProcessMessages) return { messages: [], commit: null };
  const sessionId = rawSessionId(input);
  const transcriptPath = firstString(input.transcript_path, input.transcriptPath);
  if (!sessionId || !transcriptPath || path.extname(transcriptPath).toLowerCase() !== '.jsonl') {
    return { messages: [], commit: null };
  }

  let stat;
  try { stat = await fs.stat(transcriptPath); } catch { return { messages: [], commit: null }; }
  if (!stat.isFile()) return { messages: [], commit: null };

  const state = await readTranscriptState(sessionId, transcriptPath, stat);
  let start = state.offset;
  let skippedBytes = 0;
  if (stat.size - start > MAX_TRANSCRIPT_READ_BYTES) {
    const newStart = stat.size - MAX_TRANSCRIPT_READ_BYTES;
    skippedBytes = Math.max(0, newStart - start);
    start = newStart;
  }
  if (stat.size <= start) {
    return {
      messages: [],
      commit: { ...state, transcriptPath, offset: stat.size },
    };
  }

  const handle = await fs.open(transcriptPath, 'r');
  let buffer;
  try {
    const length = stat.size - start;
    buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
  } finally {
    await handle.close();
  }

  let text = buffer.toString('utf8');
  let prefixBytes = 0;
  if (start !== state.offset) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline < 0) return { messages: [], commit: null };
    const prefix = text.slice(0, firstNewline + 1);
    prefixBytes = Buffer.byteLength(prefix, 'utf8');
    text = text.slice(firstNewline + 1);
  }

  let complete = text;
  if (!text.endsWith('\n')) {
    const lastNewline = text.lastIndexOf('\n');
    if (lastNewline < 0) return { messages: [], commit: null };
    complete = text.slice(0, lastNewline + 1);
  }
  const consumedBytes = Buffer.byteLength(complete, 'utf8');
  const nextOffset = start + prefixBytes + consumedBytes;
  const responseEntries = [];
  const fallbackEntries = [];

  for (const line of complete.split('\n')) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    const payload = record?.payload;
    if (record?.type === 'response_item'
        && payload?.type === 'message'
        && payload?.role === 'assistant'
        && ['commentary', 'final_answer'].includes(payload?.phase)) {
      const assistantText = extractTranscriptText(payload);
      if (assistantText.trim()) {
        responseEntries.push({ text: assistantText, phase: payload.phase, timestamp: record.timestamp });
      }
    } else if (record?.type === 'event_msg' && payload?.type === 'agent_message') {
      const assistantText = firstString(payload.message);
      if (assistantText.trim()) {
        fallbackEntries.push({ text: assistantText, phase: payload.phase, timestamp: record.timestamp });
      }
    }
  }

  const messages = transcriptAssistantMessages(responseEntries, fallbackEntries);
  if (skippedBytes > 0) {
    messages.unshift(...chunkMessage(
      'assistant',
      '[过程同步提示]',
      `首次增量读取跳过了过大的历史 transcript 前段 ${skippedBytes} bytes；之后的可见过程消息仍已按顺序同步。`,
      new Date().toISOString(),
      8000,
    ));
  }
  return {
    messages,
    commit: { ...state, transcriptPath, offset: nextOffset },
  };
}

async function commitTranscriptState(commit) {
  if (!commit) return;
  await fs.mkdir(CONFIG.transcriptStateDir, { recursive: true, mode: 0o700 });
  const temp = `${commit.stateFile}.tmp-${process.pid}-${randomUUID()}`;
  const body = JSON.stringify({
    version: 1,
    transcriptPath: commit.transcriptPath,
    fingerprint: commit.fingerprint,
    offset: commit.offset,
    lastFinalHash: commit.lastFinalHash || '',
    updatedAt: new Date().toISOString(),
  });
  await fs.writeFile(temp, body, { encoding: 'utf8', mode: 0o600 });
  try {
    await fs.rename(temp, commit.stateFile);
  } catch {
    // Windows cannot reliably rename a file over an existing destination.
    await fs.writeFile(commit.stateFile, body, { encoding: 'utf8', mode: 0o600 });
    await fs.unlink(temp).catch(() => {});
  }
}

function containsAssistantText(messages, rawText) {
  const needle = redactString(rawText).trim().slice(0, 256);
  return Boolean(needle) && messages.some((message) => message.role === 'assistant' && message.content.includes(needle));
}

async function prepareEvent(input) {
  const event = getEventName(input);
  const sessionId = rawSessionId(input);
  if (!sessionId) return { payloads: [], commit: null };
  let messages = [];
  let commit = null;

  if (event === 'UserPromptSubmit') {
    messages = userPromptMessages(input);
  } else if (event === 'PostToolUse') {
    messages = toolProcessMessages(input);
  } else if (event === 'Stop' || event === 'SessionEnd') {
    const harvested = await harvestTranscript(input);
    messages = harvested.messages;
    commit = harvested.commit;
    if (event === 'Stop') {
      const fallback = firstString(input.last_assistant_message, input.lastAssistantMessage, input.message);
      const finalHash = fallback.trim()
        ? createHash('sha256').update(redactString(fallback).trim()).digest('hex')
        : '';
      if (fallback.trim()
          && commit?.lastFinalHash !== finalHash
          && !containsAssistantText(messages, fallback)) {
        messages.push(...chunkMessage(
          'assistant',
          '[Codex 最终结论]',
          fallback,
          validTimestamp(firstString(input.event_time, input.eventTime, input.timestamp, input.created_at, input.createdAt)),
          CONFIG.maxVisibleMessageChars,
        ));
      }
      if (commit && finalHash) commit.lastFinalHash = finalHash;
    }
  }

  const identifiedMessages = attachStableMessageIds(input, event, sessionId, messages);
  return { payloads: payloadsForMessages(sessionId, identifiedMessages), commit };
}

function isReady() {
  return Boolean(CONFIG.hubUrl && CONFIG.serviceId && CONFIG.userId && CONFIG.teamId && CONFIG.agentId && CONFIG.userKey && CONFIG.allowedRoots.length === 1);
}

async function ensureQueueDirs() {
  await fs.mkdir(CONFIG.queueDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(QUARANTINE_DIR, { recursive: true, mode: 0o700 });
  await fs.mkdir(CONFIG.transcriptStateDir, { recursive: true, mode: 0o700 });
}

class HubError extends Error {
  constructor(status, code = 0) {
    super(`memory hub returned HTTP ${status}, code ${code}`);
    this.status = status;
    this.code = code;
  }
}

async function postImport(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(`${CONFIG.hubUrl}/api/v1/chat-memory/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tdai-Service-Id': CONFIG.serviceId,
        'X-Tdai-User-Key': CONFIG.userKey,
      },
      body,
      signal: controller.signal,
    });
    const envelope = await response.json().catch(() => null);
    if (!response.ok || !envelope || envelope.code !== 0) {
      throw new HubError(response.status, Number(envelope?.code || 0));
    }
    return envelope.data;
  } finally {
    clearTimeout(timer);
  }
}

async function enqueueImport(body, sequence = 0) {
  await ensureQueueDirs();
  const record = { createdAt: new Date().toISOString(), attempts: 0, body };
  const file = path.join(CONFIG.queueDir, `${Date.now()}-${process.pid}-${String(sequence).padStart(4, '0')}-${randomUUID()}.json`);
  await fs.writeFile(file, JSON.stringify(record), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

async function quarantine(claimPath, fileName, reason) {
  await ensureQueueDirs();
  const safeReason = String(reason || 'invalid').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'invalid';
  await fs.rename(claimPath, path.join(QUARANTINE_DIR, `${fileName}.${safeReason}-${Date.now()}`));
}

function hasValidStableMessageIds(body) {
  let payload;
  try { payload = JSON.parse(body); } catch { return false; }
  return Array.isArray(payload?.messages)
    && payload.messages.length > 0
    && payload.messages.every((message) => (
      typeof message?.id === 'string'
      && /^[A-Za-z0-9._-]{1,128}$/.test(message.id)
    ));
}

function isPermanent(error) {
  return error instanceof HubError && ([400, 409, 413].includes(error.status) || [400, 409, 413].includes(error.code));
}

async function recoverStaleClaims() {
  await ensureQueueDirs();
  const entries = await fs.readdir(CONFIG.queueDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes('.json.sending-')) continue;
    const claimPath = path.join(CONFIG.queueDir, entry.name);
    let stat;
    try { stat = await fs.stat(claimPath); } catch { continue; }
    if (Date.now() - stat.mtimeMs < 60_000) continue;
    const original = entry.name.replace(/\.sending-.+$/, '');
    try { await fs.rename(claimPath, path.join(CONFIG.queueDir, original)); } catch {}
  }
}

async function flushQueue() {
  const result = { sent: 0, pending: 0, quarantined: 0 };
  if (!isReady()) return result;
  await recoverStaleClaims();
  const entries = await fs.readdir(CONFIG.queueDir, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.json')).map((entry) => entry.name).sort().slice(0, CONFIG.maxFlushPerRun);
  for (const fileName of files) {
    const filePath = path.join(CONFIG.queueDir, fileName);
    const claimPath = `${filePath}.sending-${process.pid}-${Date.now()}`;
    try { await fs.rename(filePath, claimPath); } catch { continue; }
    let record;
    try { record = JSON.parse(await fs.readFile(claimPath, 'utf8')); } catch {
      await quarantine(claimPath, fileName, 'invalid-json');
      result.quarantined += 1;
      continue;
    }
    if (typeof record?.body !== 'string' || !record.body.trim()) {
      await quarantine(claimPath, fileName, 'empty-body');
      result.quarantined += 1;
      continue;
    }
    if (!hasValidStableMessageIds(record.body)) {
      await quarantine(claimPath, fileName, 'missing-or-invalid-stable-message-id');
      result.quarantined += 1;
      continue;
    }
    try {
      await postImport(record.body);
      await fs.unlink(claimPath);
      result.sent += 1;
    } catch (error) {
      if (isPermanent(error)) {
        await quarantine(claimPath, fileName, `http-${error.status || error.code}`);
        result.quarantined += 1;
        continue;
      }
      const retry = {
        ...record,
        attempts: Number(record?.attempts || 0) + 1,
        lastAttemptAt: new Date().toISOString(),
        lastError: error instanceof Error ? error.message : String(error),
      };
      try {
        await fs.writeFile(filePath, JSON.stringify(retry), { encoding: 'utf8', mode: 0o600 });
        await fs.unlink(claimPath);
      } catch {}
      break;
    }
  }
  const remaining = await fs.readdir(CONFIG.queueDir, { withFileTypes: true });
  result.pending = remaining.filter((entry) => entry.isFile() && (entry.name.endsWith('.json') || entry.name.includes('.json.sending-'))).length;
  return result;
}

async function parseInput() {
  const raw = await readStdin();
  try { return JSON.parse(raw); } catch { return {}; }
}

async function runWorker() {
  const input = await parseInput();
  try {
    const prepared = await prepareEvent(input);
    for (let index = 0; index < prepared.payloads.length; index += 1) {
      await enqueueImport(JSON.stringify(sanitize(prepared.payloads[index])), index);
    }
    await commitTranscriptState(prepared.commit);
    await flushQueue();
  } catch {}
}

async function runHook() {
  const input = await parseInput();
  process.stdout.write('{}');
  if (!(await isAllowedWorkspace(getWorkspaceRoot(input))) || !isReady()) return;
  if (getEventName(input) === 'PostToolUse' && isAgentMemorySelfToolEvent(input)) return;
  try {
    const child = spawn(process.execPath, [CURRENT_FILE, '--worker'], {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: process.platform === 'win32',
    });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(sanitize(input)));
    if (typeof child.stdin.unref === 'function') child.stdin.unref();
    child.unref();
  } catch {}
}

if (process.argv.includes('--check-path')) {
  const index = process.argv.indexOf('--check-path');
  process.stdout.write(JSON.stringify({
    allowed: await isAllowedWorkspace(process.argv[index + 1] || ''),
    ready: isReady(),
    user_id: CONFIG.userId || null,
    team_id: CONFIG.teamId || null,
    agent_id: CONFIG.agentId || null,
  }));
} else if (process.argv.includes('--sync-event')) {
  const input = await parseInput();
  const allowed = await isAllowedWorkspace(getWorkspaceRoot(input));
  const prepared = allowed && isReady() ? await prepareEvent(input) : { payloads: [], commit: null };
  if (prepared.payloads.length === 0) {
    process.stdout.write(JSON.stringify({ allowed, ready: isReady(), imported: false }));
  } else {
    let acceptedCount = 0;
    for (const payload of prepared.payloads) {
      const data = await postImport(JSON.stringify(sanitize(payload)));
      acceptedCount += Number(data?.accepted_count || 0);
    }
    await commitTranscriptState(prepared.commit);
    process.stdout.write(JSON.stringify({ allowed: true, ready: true, imported: true, accepted_count: acceptedCount }));
  }
} else if (process.argv.includes('--test-map')) {
  const input = await parseInput();
  const allowed = await isAllowedWorkspace(getWorkspaceRoot(input));
  const prepared = allowed ? await prepareEvent(input) : { payloads: [], commit: null };
  process.stdout.write(JSON.stringify({ allowed, payloads: sanitize(prepared.payloads) }));
} else if (process.argv.includes('--flush')) {
  process.stdout.write(JSON.stringify(await flushQueue()));
} else if (process.argv.includes('--worker')) {
  await runWorker();
} else {
  await runHook();
}
HOOK_JS

INSTALL_JS="$TEMP_DIR/install-hooks.mjs"
cat >"$INSTALL_JS" <<'INSTALL_JS'
import fs from 'node:fs';
import path from 'node:path';

const [nodeBin, hookFile, hookSource, wrapperFile, hooksJson] = process.argv.slice(2);

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function backup(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${file}.bak-${stamp}`;
  fs.copyFileSync(file, target);
  return target;
}

fs.mkdirSync(path.dirname(hookFile), { recursive: true, mode: 0o700 });
backup(hookFile);
backup(wrapperFile);
fs.copyFileSync(hookSource, hookFile);
fs.chmodSync(hookFile, 0o600);
fs.writeFileSync(wrapperFile, `#!/bin/sh\nexec ${shellQuote(nodeBin)} ${shellQuote(hookFile)} "$@"\n`, { encoding: 'utf8', mode: 0o700 });
fs.chmodSync(wrapperFile, 0o700);

let config = { hooks: {} };
if (fs.existsSync(hooksJson)) {
  const raw = fs.readFileSync(hooksJson, 'utf8');
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`existing Codex hooks file is invalid JSON; left unchanged: ${hooksJson}`);
  }
  backup(hooksJson);
}
if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
if (!config.hooks || typeof config.hooks !== 'object' || Array.isArray(config.hooks)) config.hooks = {};

const command = shellQuote(wrapperFile);
for (const event of ['UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']) {
  const groups = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
  const preserved = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
      preserved.push(group);
      continue;
    }
    const handlers = group.hooks.filter((handler) => {
      const existing = typeof handler?.command === 'string' ? handler.command : '';
      return !existing.includes(wrapperFile);
    });
    if (handlers.length > 0) preserved.push({ ...group, hooks: handlers });
  }
  preserved.push({ hooks: [{ type: 'command', command, timeout: 5 }] });
  config.hooks[event] = preserved;
}

fs.mkdirSync(path.dirname(hooksJson), { recursive: true, mode: 0o700 });
fs.writeFileSync(hooksJson, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
fs.chmodSync(hooksJson, 0o600);
process.stdout.write(JSON.stringify({ hooks_json: hooksJson, hook_file: hookFile, wrapper: wrapperFile }));
INSTALL_JS

info "checking hub identity, team membership, and user-owned agent"
SETUP_RESULT="$($NODE_BIN "$BOOTSTRAP_JS" setup "$HUB_URL" "$SERVICE_ID" "$TEAM_ID" "$EXPECTED_USER_ID" "$AGENT_NAME" "$PROJECT_ROOT" "$TEMP_KEY_FILE" "$KEY_FILE" "$CONFIG_FILE" "$QUEUE_DIR" "$TRANSCRIPT_STATE_DIR")"
printf '%s\n' "$SETUP_RESULT" | "$NODE_BIN" -e 'const fs=require("node:fs"); const x=JSON.parse(fs.readFileSync(0,"utf8")); if(x.user_id!==process.argv[1]||x.team_id!==process.argv[2]||!x.agent_id) process.exit(1);' "$EXPECTED_USER_ID" "$TEAM_ID"

info "installing and merging Codex hooks without replacing unrelated handlers"
INSTALL_RESULT="$($NODE_BIN "$INSTALL_JS" "$NODE_BIN" "$HOOK_FILE" "$HOOK_SOURCE" "$HOOK_WRAPPER" "$HOOKS_JSON")"

ALLOWED_CHECK="$($HOOK_WRAPPER --check-path "$PROJECT_ROOT")"
DENIED_ROOT="$(dirname "$PROJECT_ROOT")"
DENIED_CHECK="$($HOOK_WRAPPER --check-path "$DENIED_ROOT")"
printf '%s\n%s\n' "$ALLOWED_CHECK" "$DENIED_CHECK" | "$NODE_BIN" -e '
const fs=require("node:fs");
const rows=fs.readFileSync(0,"utf8").trim().split(/\n/).map(JSON.parse);
if(!rows[0]?.allowed || !rows[0]?.ready || rows[1]?.allowed) process.exit(1);
' || fail "project allowlist self-test failed"

SMOKE_ID="onboard-$(date +%s)-$$"
ALLOWED_EVENT="$($NODE_BIN -e 'process.stdout.write(JSON.stringify({session_id:process.argv[1],cwd:process.argv[2],hook_event_name:"UserPromptSubmit",prompt:"[DreamList Agentmemory onboarding smoke test]"}))' "$SMOKE_ID" "$PROJECT_ROOT")"
DENIED_EVENT="$($NODE_BIN -e 'process.stdout.write(JSON.stringify({session_id:process.argv[1],cwd:process.argv[2],hook_event_name:"UserPromptSubmit",prompt:"[This denied-path marker must never be uploaded]"}))' "$SMOKE_ID-denied" "$DENIED_ROOT")"

info "running one allowed import and one denied-path fail-closed check"
ALLOWED_SYNC="$(printf '%s' "$ALLOWED_EVENT" | "$HOOK_WRAPPER" --sync-event)"
DENIED_SYNC="$(printf '%s' "$DENIED_EVENT" | "$HOOK_WRAPPER" --sync-event)"
printf '%s\n%s\n' "$ALLOWED_SYNC" "$DENIED_SYNC" | "$NODE_BIN" -e '
const fs=require("node:fs");
const rows=fs.readFileSync(0,"utf8").trim().split(/\n/).map(JSON.parse);
if(!rows[0]?.allowed || !rows[0]?.imported || Number(rows[0]?.accepted_count || 0) < 1 || rows[1]?.allowed || rows[1]?.imported) process.exit(1);
' || fail "hook delivery self-test failed"

SHARE_RESULT="$($NODE_BIN "$BOOTSTRAP_JS" share "$CONFIG_FILE")"
printf '%s' "$SHARE_RESULT" | "$NODE_BIN" -e 'const fs=require("node:fs"); const x=JSON.parse(fs.readFileSync(0,"utf8")); if(x.visibility!=="team") process.exit(1);' || fail "chat-memory asset was not shared to the team"

chmod 600 "$KEY_FILE" "$CONFIG_FILE" "$HOOK_FILE" "$HOOKS_JSON"
chmod 700 "$HOOK_WRAPPER" "$AGENTMEMORY_DIR" "$QUEUE_DIR" "$QUEUE_DIR/quarantine" "$TRANSCRIPT_STATE_DIR" "$CODEX_DIR" "$HOOK_DIR"

info "installed successfully"
printf '  user_id:      %s\n' "$EXPECTED_USER_ID"
printf '  team_id:      %s\n' "$TEAM_ID"
printf '  hub_url:      %s\n' "$HUB_URL"
printf '  allowed_root: %s\n' "$PROJECT_ROOT"
printf '  hooks:        %s\n' "$HOOKS_JSON"
printf '\nOpen Codex in this DreamList directory, run /hooks, and trust the four new user hooks.\n'
