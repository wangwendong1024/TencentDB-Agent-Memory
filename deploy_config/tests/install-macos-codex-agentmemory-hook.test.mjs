import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const INSTALLER_FILE = path.resolve(TEST_DIR, '..', 'install-macos-codex-agentmemory.sh');
const HOOK_START = 'cat >"$HOOK_SOURCE" <<\'HOOK_JS\'\n';
const HOOK_END = '\nHOOK_JS\n\nINSTALL_JS=';

let tempRoot;
let workspaceRoot;
let hookFile;
let configFile;

function extractEmbeddedHook(installer) {
  const normalized = installer.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(HOOK_START);
  const end = normalized.indexOf(HOOK_END, start + HOOK_START.length);
  assert.notEqual(start, -1, 'embedded Hook start marker is missing');
  assert.notEqual(end, -1, 'embedded Hook end marker is missing');
  return normalized.slice(start + HOOK_START.length, end);
}

function mapEvent(event) {
  const run = spawnSync(process.execPath, [hookFile, '--test-map'], {
    cwd: workspaceRoot,
    env: { ...process.env, TDAI_MEMORY_SYNC_CONFIG: configFile },
    input: JSON.stringify(event),
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || 'embedded Hook exited unsuccessfully');
  assert.equal(run.signal, null, run.stderr || 'embedded Hook was terminated');
  return JSON.parse(run.stdout);
}

function toolEvent(overrides = {}) {
  return {
    hook_event_name: 'PostToolUse',
    session_id: 'session-hook-test',
    turn_id: 'turn-hook-test',
    tool_use_id: 'tool-use-hook-test',
    cwd: workspaceRoot,
    tool_name: 'functions.exec',
    tool_input: { code: 'await tools.web__run({ search_query: [{ q: "test" }] })' },
    tool_response: { ok: true },
    ...overrides,
  };
}

function messagesOf(mapped) {
  return mapped.payloads.flatMap((payload) => payload.messages);
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'tdai-codex-hook-test-'));
  workspaceRoot = path.join(tempRoot, 'workspace');
  hookFile = path.join(tempRoot, 'dreamlist-agentmemory-observe.mjs');
  configFile = path.join(tempRoot, 'tencentdb-sync.json');
  const keyFile = path.join(tempRoot, 'user-key');
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(keyFile, 'test-user-key\n', 'utf8');
  const installer = await readFile(INSTALLER_FILE, 'utf8');
  await writeFile(hookFile, extractEmbeddedHook(installer), 'utf8');
  await writeFile(configFile, `${JSON.stringify({
    hubUrl: 'http://127.0.0.1:1',
    serviceId: 'svc-test',
    userId: 'user-test',
    teamId: 'team-test',
    agentId: 'agent-test',
    allowedRoots: [workspaceRoot],
    userKeyFile: keyFile,
    queueDir: path.join(tempRoot, 'queue'),
    transcriptStateDir: path.join(tempRoot, 'transcript-state'),
    captureProcessMessages: true,
    captureToolEvents: true,
    maxVisibleMessageChars: 32768,
    maxToolEventChars: 32768,
  }, null, 2)}\n`, 'utf8');
});

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

test('drops direct Agentmemory MCP PostToolUse events', () => {
  const mapped = mapEvent(toolEvent({
    tool_name: 'mcp__tencentdb_agent_memory__agent_memory_search_all',
    tool_input: { query: 'history' },
  }));

  assert.equal(mapped.allowed, true);
  assert.deepEqual(mapped.payloads, []);
});

test('drops functions.exec wrappers when input or output contains an Agentmemory tool marker', () => {
  const marker = 'mcp__tencentdb_agent_memory__agent_memory_inject';
  const inputWrapped = mapEvent(toolEvent({
    tool_use_id: 'wrapped-input',
    tool_input: { code: `await tools.${marker}({})` },
  }));
  const outputWrapped = mapEvent(toolEvent({
    tool_use_id: 'wrapped-output',
    tool_response: { content: [{ type: 'text', text: `nested call: ${marker}` }] },
  }));
  const sensitiveFieldWrapped = mapEvent(toolEvent({
    tool_name: 'functions.exec_command',
    tool_use_id: 'wrapped-sensitive-field',
    tool_input: { api_key: marker },
  }));

  assert.deepEqual(inputWrapped.payloads, []);
  assert.deepEqual(outputWrapped.payloads, []);
  assert.deepEqual(sensitiveFieldWrapped.payloads, []);
});

test('preserves unrelated tool events, including non-wrapper output that only mentions the marker', () => {
  const ordinaryExec = mapEvent(toolEvent());
  const ordinaryTool = mapEvent(toolEvent({
    tool_name: 'web__run',
    tool_use_id: 'ordinary-web-tool',
    tool_response: { note: 'documentation mentions mcp__tencentdb_agent_memory__ but no wrapped call ran' },
  }));

  assert.equal(messagesOf(ordinaryExec).length, 1);
  assert.equal(messagesOf(ordinaryTool).length, 1);
});

test('carries deterministic message ids through Hub import payloads across retries', async () => {
  const event = toolEvent();
  const first = mapEvent(event);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const retried = mapEvent(event);
  const firstMessage = messagesOf(first)[0];
  const retriedMessage = messagesOf(retried)[0];

  assert.match(firstMessage.id, /^codex-hook-[0-9a-f]{40}$/);
  assert.equal(firstMessage.id, retriedMessage.id);
  assert.equal(firstMessage.content, retriedMessage.content);

  const differentEvent = mapEvent(toolEvent({ tool_use_id: 'another-tool-use' }));
  assert.notEqual(firstMessage.id, messagesOf(differentEvent)[0].id);
});

test('assigns a unique stable id to every chunk and every message source', () => {
  const chunked = mapEvent(toolEvent({
    tool_use_id: 'chunked-tool-use',
    tool_response: { output: 'x'.repeat(20000) },
  }));
  const chunkedMessages = messagesOf(chunked);
  assert.ok(chunkedMessages.length > 1);
  assert.equal(new Set(chunkedMessages.map((message) => message.id)).size, chunkedMessages.length);
  assert.ok(chunkedMessages.every((message) => /^codex-hook-[0-9a-f]{40}$/.test(message.id)));

  const prompt = mapEvent({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-hook-test',
    cwd: workspaceRoot,
    prompt: '请验证每条发往 Hub 的消息都有稳定 ID。',
  });
  assert.match(messagesOf(prompt)[0].id, /^codex-hook-[0-9a-f]{40}$/);
});

test('distinguishes repeated prompts and honors stable generation ids', () => {
  const base = {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'session-hook-test',
    cwd: workspaceRoot,
    prompt: '同一个真实提示可以在不同轮次重复发送。',
  };
  const firstWithoutSourceId = messagesOf(mapEvent(base))[0];
  const secondWithoutSourceId = messagesOf(mapEvent(base))[0];
  assert.notEqual(firstWithoutSourceId.id, secondWithoutSourceId.id);

  const firstRetry = messagesOf(mapEvent({ ...base, generation_id: 'generation-one' }))[0];
  const secondRetry = messagesOf(mapEvent({ ...base, generation_id: 'generation-one' }))[0];
  const nextTurn = messagesOf(mapEvent({ ...base, generation_id: 'generation-two' }))[0];
  assert.equal(firstRetry.id, secondRetry.id);
  assert.equal(firstRetry.content, secondRetry.content);
  assert.notEqual(firstRetry.id, nextTurn.id);
});
