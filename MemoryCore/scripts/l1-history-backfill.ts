import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { StandaloneLLMRunnerFactory } from "../src/adapters/standalone/llm-runner.js";
import type { ConversationMessage } from "../src/core/conversation/l0-recorder.js";
import { extractL1Memories } from "../src/core/record/l1-extractor.js";
import { evaluateBackfillEvidence } from "../src/core/record/l1-backfill-evidence-gate.js";
import {
  containsSensitiveMemoryContent,
  isLowValueProcessMemory,
  isToolProcessEnvelope,
} from "../src/core/record/l1-quality-gate.js";
import { StorageAdapter } from "../src/core/storage/adapter.js";
import { LocalStorageBackend } from "../src/core/storage/local-backend.js";
import { createStoreBundle } from "../src/core/store/factory.js";
import { loadGatewayConfig } from "../src/gateway/config.js";

type Mode = "plan" | "shadow" | "live";

interface SourceRow {
  record_id: string;
  session_key: string;
  session_id: string;
  team_id: string;
  task_id: string;
  user_id: string;
  agent_id: string;
  role: "user" | "assistant";
  message_text: string;
  recorded_at: string;
  timestamp: number;
}

interface Manifest {
  schemaVersion: 1;
  operationId: string;
  mode: Mode;
  sessionKey: string;
  lowerExclusiveMs: number;
  upperInclusiveMs: number;
  cursorRecordedAt: string;
  cursorRecordId: string;
  processedMessages: number;
  storedMemories: number;
  completedBatches: number;
  status: "running" | "completed" | "failed";
  lastError?: string;
  updatedAt: string;
}

function arg(name: string, fallback?: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.slice(2).find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? fallback;
}

function required(name: string): string {
  const value = arg(name);
  if (!value) throw new Error(`Missing --${name}=...`);
  return value;
}

function integer(name: string, fallback?: number): number {
  const raw = arg(name, fallback === undefined ? undefined : String(fallback));
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid --${name}`);
  return value;
}

function safeOperationId(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value)) throw new Error("Invalid --operation-id");
  return value;
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await fsp.rename(temp, file);
}

async function acquireLock(lockPath: string, operationId: string): Promise<void> {
  const owner = { pid: process.pid, operationId, createdAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fsp.open(lockPath, "wx");
      await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
      await handle.close();
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let active = false;
      try {
        const prior = JSON.parse(await fsp.readFile(lockPath, "utf8")) as { pid?: unknown; operationId?: unknown };
        if (typeof prior.pid === "number" && prior.operationId === operationId) {
          const commandLine = await fsp.readFile(`/proc/${prior.pid}/cmdline`, "utf8");
          active = commandLine.includes("l1-history-backfill") && commandLine.includes(operationId);
        }
      } catch {
        active = false;
      }
      if (active) throw new Error(`Backfill lock is already held: ${lockPath}`);
      const stale = await fsp.stat(lockPath);
      if (stale.isDirectory()) await fsp.rm(lockPath, { recursive: true });
      else await fsp.unlink(lockPath);
    }
  }
  throw new Error(`Unable to acquire backfill lock: ${lockPath}`);
}

async function readCoveredSourceIds(recordsDir: string): Promise<Set<string>> {
  const covered = new Set<string>();
  let names: string[] = [];
  try { names = await fsp.readdir(recordsDir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return covered;
    throw error;
  }
  for (const name of names.filter((item) => item.endsWith(".jsonl")).sort()) {
    const text = await fsp.readFile(path.join(recordsDir, name), "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parsed = JSON.parse(line) as { source_message_ids?: unknown };
      if (!Array.isArray(parsed.source_message_ids)) continue;
      for (const id of parsed.source_message_ids) if (typeof id === "string") covered.add(id);
    }
  }
  return covered;
}

function stableRecordId(operationId: string, sourceIds: string[], content: string, index: number): string {
  const digest = crypto.createHash("sha256")
    .update(JSON.stringify([operationId, [...sourceIds].sort(), content, index]))
    .digest("hex")
    .slice(0, 32);
  return `m_backfill_${digest}`;
}

function queryBatch(db: DatabaseSync, params: {
  sessionKey: string;
  lowerIso: string;
  upperIso: string;
  cursorAt: string;
  cursorId: string;
  limit: number;
}): SourceRow[] {
  return db.prepare(`
    WITH ranked_l0 AS (
      SELECT record_id, session_key, session_id, team_id, task_id, user_id, agent_id,
             role, message_text, recorded_at, timestamp,
             ROW_NUMBER() OVER (
               PARTITION BY session_key, session_id, team_id, task_id, user_id, agent_id,
                            role, message_text, timestamp,
                            CASE WHEN timestamp > 0 THEN '' ELSE record_id END
               ORDER BY recorded_at ASC, record_id ASC
             ) AS exact_event_rank
      FROM l0_conversations
      WHERE session_key = ? AND recorded_at > ? AND recorded_at <= ?
    )
    SELECT record_id, session_key, session_id, team_id, task_id, user_id, agent_id,
           role, message_text, recorded_at, timestamp
    FROM ranked_l0
    WHERE exact_event_rank = 1
      AND (recorded_at > ? OR (recorded_at = ? AND record_id > ?))
    ORDER BY recorded_at ASC, record_id ASC
    LIMIT ?
  `).all(
    params.sessionKey, params.lowerIso, params.upperIso,
    params.cursorAt, params.cursorAt, params.cursorId, params.limit,
  ) as unknown as SourceRow[];
}

const logger = {
  debug: (message: string) => console.error(message),
  info: (message: string) => console.error(message),
  warn: (message: string) => console.error(message),
  error: (message: string) => console.error(message),
};

async function main(): Promise<void> {
  const mode = required("mode") as Mode;
  if (!(["plan", "shadow", "live"] as string[]).includes(mode)) throw new Error("--mode must be plan, shadow, or live");
  const operationId = safeOperationId(required("operation-id"));
  const sessionKey = required("session-key");
  const lowerExclusiveMs = integer("lower-exclusive-ms");
  const upperInclusiveMs = integer("upper-inclusive-ms");
  if (upperInclusiveMs <= lowerExclusiveMs) throw new Error("Upper boundary must be greater than lower boundary");
  const batchSize = Math.min(integer("batch-size", 10), 10);
  const maxBatches = integer("max-batches", mode === "shadow" ? 10 : 1);
  const config = loadGatewayConfig();
  const sourceDataDir = path.resolve(arg("data-dir", config.data.baseDir)!);
  const outputDir = mode === "live"
    ? sourceDataDir
    : path.join(sourceDataDir, ".backfill-shadow", operationId);
  const stateDir = path.join(sourceDataDir, ".metadata", "l1-history-backfill");
  const manifestPath = path.join(stateDir, `${operationId}.${mode}.json`);
  const lockPath = path.join(stateDir, `${operationId}.${mode}.lock`);
  await fsp.mkdir(stateDir, { recursive: true });
  await acquireLock(lockPath, operationId);

  let db: DatabaseSync | undefined;
  let vectorStore: ReturnType<typeof createStoreBundle>["store"] | undefined;
  try {
    const lowerIso = new Date(lowerExclusiveMs).toISOString();
    const upperIso = new Date(upperInclusiveMs).toISOString();
    let manifest: Manifest;
    if (fs.existsSync(manifestPath)) {
      manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as Manifest;
      if (manifest.operationId !== operationId || manifest.sessionKey !== sessionKey ||
          manifest.lowerExclusiveMs !== lowerExclusiveMs || manifest.upperInclusiveMs !== upperInclusiveMs) {
        throw new Error("Existing manifest scope does not match requested scope");
      }
    } else {
      manifest = {
        schemaVersion: 1, operationId, mode, sessionKey, lowerExclusiveMs, upperInclusiveMs,
        cursorRecordedAt: lowerIso, cursorRecordId: "", processedMessages: 0,
        storedMemories: 0, completedBatches: 0, status: "running", updatedAt: new Date().toISOString(),
      };
      await atomicJson(manifestPath, manifest);
    }

    db = new DatabaseSync(path.join(sourceDataDir, "vectors.db"), { readOnly: true });
    const first = queryBatch(db, {
      sessionKey, lowerIso, upperIso, cursorAt: manifest.cursorRecordedAt,
      cursorId: manifest.cursorRecordId, limit: batchSize,
    });
    if (mode === "plan") {
      const count = db.prepare(`
        WITH ranked_l0 AS (
          SELECT record_id, ROW_NUMBER() OVER (
            PARTITION BY session_key, session_id, team_id, task_id, user_id, agent_id,
                         role, message_text, timestamp,
                         CASE WHEN timestamp > 0 THEN '' ELSE record_id END
            ORDER BY recorded_at ASC, record_id ASC
          ) AS exact_event_rank
          FROM l0_conversations
          WHERE session_key = ? AND recorded_at > ? AND recorded_at <= ?
        ) SELECT COUNT(*) AS count FROM ranked_l0 WHERE exact_event_rank = 1
      `).get(sessionKey, lowerIso, upperIso) as { count: number };
      console.log(JSON.stringify({ operationId, mode, exactUniqueMessages: count.count, firstBatch: first.length, manifestPath }, null, 2));
      return;
    }

    const covered = await readCoveredSourceIds(path.join(outputDir, "records"));
    const storage = new StorageAdapter(new LocalStorageBackend({ rootDir: outputDir, logger }));
    const bundle = createStoreBundle(config.memory, { dataDir: outputDir, logger });
    vectorStore = bundle.store;
    await vectorStore.init(bundle.embedding?.getProviderInfo?.());
    if (vectorStore.isDegraded()) throw new Error("Vector store is degraded");
    const runner = new StandaloneLLMRunnerFactory({ config: config.llm, logger }).createRunner({ enableTools: false });

    for (let batchIndex = 0; batchIndex < maxBatches; batchIndex++) {
      const rows = queryBatch(db, {
        sessionKey, lowerIso, upperIso, cursorAt: manifest.cursorRecordedAt,
        cursorId: manifest.cursorRecordId, limit: batchSize,
      });
      if (rows.length === 0) {
        manifest.status = "completed";
        manifest.updatedAt = new Date().toISOString();
        await atomicJson(manifestPath, manifest);
        break;
      }
      const coveredCount = rows.filter((row) => covered.has(row.record_id)).length;
      if (coveredCount !== 0 && coveredCount !== rows.length) throw new Error(`Partial batch already persisted (${coveredCount}/${rows.length}); stop for reconciliation`);
      if (coveredCount === 0) {
        const messages: ConversationMessage[] = rows.map((row) => ({
          id: row.record_id,
          role: row.role,
          content: row.message_text,
          timestamp: row.timestamp > 0 ? row.timestamp : Date.parse(row.recorded_at),
        }));
        const sourceIds = rows.map((row) => row.record_id);
        const result = await extractL1Memories({
          messages,
          sessionKey,
          sessionId: rows[0]!.session_id,
          taskId: rows[0]!.task_id || undefined,
          teamId: rows[0]!.team_id || undefined,
          userId: rows[0]!.user_id || undefined,
          agentId: rows[0]!.agent_id || undefined,
          baseDir: outputDir,
          config: {},
          instanceId: config.instanceId,
          storage,
          options: {
            maxMessagesPerExtraction: batchSize,
            enableDedup: mode === "live",
            model: config.llm.model,
            promptMode: config.memory.promptMode,
            vectorStore,
            embeddingService: bundle.embedding,
            llmTimeoutMs: config.llm.timeoutMs,
            llmRunner: runner,
            recordIdFactory: (memory, index) => stableRecordId(operationId, sourceIds, memory.content, index),
            candidateValidator: evaluateBackfillEvidence,
          },
          logger,
        });
        for (const record of result.records) {
          if (isToolProcessEnvelope(record.content) || containsSensitiveMemoryContent(record.content)) {
            throw new Error(`Post-write quality violation in ${record.id}`);
          }
          if (isLowValueProcessMemory(record.content)) throw new Error(`Post-write low-value memory in ${record.id}`);
          for (const id of record.source_message_ids) covered.add(id);
        }
        manifest.storedMemories += result.storedCount;
      }
      const last = rows.at(-1)!;
      manifest.cursorRecordedAt = last.recorded_at;
      manifest.cursorRecordId = last.record_id;
      manifest.processedMessages += rows.length;
      manifest.completedBatches += 1;
      manifest.status = "running";
      manifest.updatedAt = new Date().toISOString();
      delete manifest.lastError;
      await atomicJson(manifestPath, manifest);
      console.log(JSON.stringify({ event: "batch_complete", mode, processedMessages: manifest.processedMessages, storedMemories: manifest.storedMemories, cursor: [manifest.cursorRecordedAt, manifest.cursorRecordId] }));
    }
    console.log(JSON.stringify({ event: "run_complete", manifestPath, ...manifest }, null, 2));
  } catch (error) {
    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8")) as Manifest;
      manifest.status = "failed";
      manifest.lastError = error instanceof Error ? error.message : String(error);
      manifest.updatedAt = new Date().toISOString();
      await atomicJson(manifestPath, manifest);
    }
    throw error;
  } finally {
    db?.close();
    await vectorStore?.close?.();
    await fsp.rm(lockPath, { force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
