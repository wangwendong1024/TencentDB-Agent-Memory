/**
 * LocalStateBackend — 进程内 Pipeline 状态后端 (开源单机版)
 *
 * 需求 #7.3: 基于进程内 Map/setTimeout/SerialQueue/文件 Checkpoint，零外部依赖。
 * 将现有 MemoryPipelineManager 中的状态管理逻辑封装为 IStateBackend 实现。
 */

import type {
  IStateBackend,
  PipelineSessionState,
  TimerEntry,
  TaskPayload,
  CaptureAtomicParams,
  CaptureAtomicResult,
  DownstreamRecoveryFenceScope,
  RecoveryReleaseTargetScope,
  ReleaseHeldTasksOptions,
} from "./types.js";
import {
  DEFAULT_PIPELINE_STATE,
  RecoveryReleaseTargetError,
  ReleaseOperationConflictError,
} from "./types.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";

interface InternalTimer {
  member: string;
  fireAtMs: number;
  handle?: ReturnType<typeof setTimeout>;
}

interface ConsumeWaiter {
  workerId: string;
  resolve: (task: TaskPayload | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LocalStateSnapshot {
  schemaVersion: 1;
  savedAt: string;
  sessionStates: Array<[string, PipelineSessionState]>;
  buffers: Array<[string, string[]]>;
  timers: Array<[string, { member: string; fireAtMs: number }]>;
  queuedTasks: TaskPayload[];
  inFlightTasks: TaskPayload[];
  heldTasks: TaskPayload[];
  appliedRecoveryManifests: string[];
  notifiedConversationIds: string[];
  releaseOperations?: ReleaseOperationRecord[];
  downstreamRecoveryFences?: DownstreamRecoveryFenceScope[];
}

interface ReleaseOperationRecord {
  releaseId: string;
  includeRecovery: boolean;
  recoveryOnly: boolean;
  /** null represents an unbounded release. */
  maxTasks: number | null;
  /** Absent on durable records created before exact-scope release support. */
  targetScope?: RecoveryReleaseTargetScope;
  released: number;
  completedAt: string;
}

export interface LocalStateBackendOptions {
  /** Build the task promoted atomically from an expired local timer. */
  onTimerExpired?: (
    entry: TimerEntry,
  ) => TaskPayload | null | void | Promise<TaskPayload | null | void>;
  /**
   * Optional durable snapshot path. When configured, local state survives a
   * process/container recreate. In-flight tasks are replayed as queued tasks
   * after restart and are made safe by the pipeline's cursor/idempotent writes.
   */
  persistencePath?: string;
}

export class LocalStateBackend implements IStateBackend {
  private static readonly MAX_NOTIFICATION_IDS = 50_000;
  private sessionStates = new Map<string, PipelineSessionState>();
  private buffers = new Map<string, string[]>();
  private timers = new Map<string, InternalTimer>();
  private taskQueue: TaskPayload[] = [];
  private inFlightTasks = new Map<string, TaskPayload & { _claimedAt: number }>();
  private heldTasks = new Map<string, TaskPayload>();
  /** Preserve one-time recovery ledger entries written by the migration helper. */
  private appliedRecoveryManifests = new Set<string>();
  private notifiedConversationIds = new Set<string>();
  private releaseOperations = new Map<string, ReleaseOperationRecord>();
  /**
   * Permanent-until-reviewed profile fences created by historical L1
   * recovery. Release/ACK/L1 completion must never remove these entries.
   */
  private downstreamRecoveryFences = new Map<string, DownstreamRecoveryFenceScope>();
  private locks = new Map<string, { ownerId: string; expireAt: number }>();
  private consumeWaiters: ConsumeWaiter[] = [];
  private onTimerExpired?: LocalStateBackendOptions["onTimerExpired"];
  private persistencePath?: string;
  private destroyed = false;

  constructor(options?: LocalStateBackendOptions) {
    this.onTimerExpired = options?.onTimerExpired;
    this.persistencePath = options?.persistencePath;
  }

  /**
   * Map key 拼成 `{instanceId}:{teamId}:{agentId}:{sessionId}` —— 与 RedisStateBackend 的
   * hash tag 形态对齐：同一 (inst, tid, aid, sess) 必然 hash 到同一桶。
   * tid/aid 缺失（旧调用）时用 "_" 占位，等价于退化到 instance 维度。
   */
  private k(instanceId: string, sessionId: string, teamId?: string, agentId?: string): string {
    return `${instanceId}:${teamId || "_"}:${agentId || "_"}:${sessionId}`;
  }

  private isTaskPayload(value: unknown): value is TaskPayload {
    if (!value || typeof value !== "object") return false;
    const task = value as Partial<TaskPayload>;
    return typeof task.id === "string" && task.id.length > 0
      && ["L1", "L2", "L3", "flush", "offload-l1", "offload-l15", "offload-l2"].includes(String(task.type))
      && typeof task.instanceId === "string" && task.instanceId.length > 0
      && typeof task.sessionId === "string" && task.sessionId.length > 0
      && typeof task.priority === "number" && Number.isFinite(task.priority)
      && typeof task.createdAt === "number" && Number.isFinite(task.createdAt);
  }

  private isReleaseOperationRecord(value: unknown): value is ReleaseOperationRecord {
    if (!value || typeof value !== "object") return false;
    const record = value as Partial<ReleaseOperationRecord>;
    return typeof record.releaseId === "string" && record.releaseId.length > 0
      && record.releaseId.length <= 128
      && typeof record.includeRecovery === "boolean"
      && typeof record.recoveryOnly === "boolean"
      && (record.maxTasks === null
        || (typeof record.maxTasks === "number"
          && Number.isSafeInteger(record.maxTasks)
          && record.maxTasks > 0))
      && (record.targetScope === undefined
        || (this.isRecoveryReleaseTargetScope(record.targetScope)
          && record.includeRecovery === true
          && record.recoveryOnly === true
          && record.maxTasks === 1
          && typeof record.released === "number"
          && record.released <= 1))
      && typeof record.released === "number"
      && Number.isSafeInteger(record.released) && record.released >= 0
      && typeof record.completedAt === "string" && record.completedAt.length > 0;
  }

  private normalizeDownstreamRecoveryFence(
    instanceId: string,
    teamId?: string,
    agentId?: string,
  ): DownstreamRecoveryFenceScope {
    return {
      instanceId,
      ...(teamId ? { teamId } : {}),
      ...(agentId ? { agentId } : {}),
    };
  }

  private downstreamRecoveryFenceKey(scope: DownstreamRecoveryFenceScope): string {
    return JSON.stringify([scope.instanceId, scope.teamId ?? "", scope.agentId ?? ""]);
  }

  private isDownstreamRecoveryFenceScope(value: unknown): value is DownstreamRecoveryFenceScope {
    if (!value || typeof value !== "object") return false;
    const scope = value as Partial<DownstreamRecoveryFenceScope>;
    return typeof scope.instanceId === "string" && scope.instanceId.length > 0
      && (scope.teamId === undefined || typeof scope.teamId === "string")
      && (scope.agentId === undefined || typeof scope.agentId === "string");
  }

  private isRecoveryReleaseTargetScope(value: unknown): value is RecoveryReleaseTargetScope {
    if (!value || typeof value !== "object") return false;
    const scope = value as Partial<RecoveryReleaseTargetScope>;
    return [scope.instanceId, scope.teamId, scope.agentId, scope.sessionId].every((id) => (
      typeof id === "string"
      && id.length > 0
      && id.length <= 256
      && id === id.trim()
      && !id.includes("\0")
    ));
  }

  private normalizeRecoveryReleaseTargetScope(
    value: RecoveryReleaseTargetScope,
  ): RecoveryReleaseTargetScope {
    const normalized = {
      instanceId: typeof value?.instanceId === "string" ? value.instanceId.trim() : "",
      teamId: typeof value?.teamId === "string" ? value.teamId.trim() : "",
      agentId: typeof value?.agentId === "string" ? value.agentId.trim() : "",
      sessionId: typeof value?.sessionId === "string" ? value.sessionId.trim() : "",
    };
    if (!this.isRecoveryReleaseTargetScope(normalized)) {
      throw new Error(
        "targetScope requires non-empty instanceId, teamId, agentId, and sessionId of at most 256 characters",
      );
    }
    return normalized;
  }

  private recoveryReleaseTargetScopeKey(scope: RecoveryReleaseTargetScope): string {
    return JSON.stringify([scope.instanceId, scope.teamId, scope.agentId, scope.sessionId]);
  }

  private sameRecoveryReleaseTargetScope(
    left: RecoveryReleaseTargetScope | undefined,
    right: RecoveryReleaseTargetScope | undefined,
  ): boolean {
    if (!left || !right) return left === right;
    return this.recoveryReleaseTargetScopeKey(left) === this.recoveryReleaseTargetScopeKey(right);
  }

  private recoveryTaskProfileScope(task: TaskPayload): DownstreamRecoveryFenceScope {
    const dataTeamId = typeof task.data?.teamId === "string" ? task.data.teamId : undefined;
    const dataAgentId = typeof task.data?.agentId === "string" ? task.data.agentId : undefined;
    return this.normalizeDownstreamRecoveryFence(
      task.instanceId,
      task.teamId || dataTeamId,
      task.agentId || dataAgentId,
    );
  }

  /**
   * A recovery task in any durable lifecycle state is enough to establish the
   * downstream fence. The set only grows here; release and ACK cannot clear it.
   */
  private deriveDownstreamRecoveryFencesFromTasks(tasks: Iterable<TaskPayload>): void {
    for (const task of tasks) {
      if (!this.isRecoveryL1Task(task)) continue;
      const scope = this.recoveryTaskProfileScope(task);
      this.downstreamRecoveryFences.set(this.downstreamRecoveryFenceKey(scope), scope);
    }
  }

  private deriveDownstreamRecoveryFences(): void {
    this.deriveDownstreamRecoveryFencesFromTasks(this.taskQueue);
    this.deriveDownstreamRecoveryFencesFromTasks(this.inFlightTasks.values());
    this.deriveDownstreamRecoveryFencesFromTasks(this.heldTasks.values());
  }

  /** Strip worker-only transient fields before writing a task to disk. */
  private durableTask(task: TaskPayload): TaskPayload {
    return Object.fromEntries(
      Object.entries(task).filter(([key]) => !key.startsWith("_")),
    ) as unknown as TaskPayload;
  }

  private l1ScopeKey(task: TaskPayload): string | undefined {
    // `flush` executes the same L1 body and must not bypass a recovery fence.
    if (task.type !== "L1" && task.type !== "flush") return undefined;
    const scope = this.recoveryTaskProfileScope(task);
    return JSON.stringify([
      scope.instanceId,
      scope.teamId ?? "",
      scope.agentId ?? "",
      task.sessionId,
    ]);
  }

  private isRecoveryL1Task(task: TaskPayload): boolean {
    return (task.type === "L1" || task.type === "flush")
      && (task.data?.recovery === true || task.data?.recoveryAwaitingApproval === true);
  }

  private taskHasScope(task: TaskPayload, scopeKey: string): boolean {
    return this.l1ScopeKey(task) === scopeKey;
  }

  private findRecoveryTask(
    tasks: Iterable<TaskPayload>,
    scopeKey: string,
  ): TaskPayload | undefined {
    for (const task of tasks) {
      if (this.isRecoveryL1Task(task) && this.taskHasScope(task, scopeKey)) return task;
    }
    return undefined;
  }

  /**
   * Coalesce an ordinary L1/flush trigger behind the exact-scope recovery
   * fence. A queued/held recovery token has not started reading yet and
   * already covers the new L0 row. If recovery is in-flight, its read may
   * already be complete, so create one deterministic held dirty token that
   * requires a fresh operator release.
   *
   * The caller owns persistence/rollback; this method mutates only in-memory
   * queue/held state in one synchronous critical section.
   */
  private coalesceBehindRecoveryFence(task: TaskPayload): boolean {
    const scopeKey = this.l1ScopeKey(task);
    if (!scopeKey || this.isRecoveryL1Task(task)) return false;

    const recoveryInFlight = this.findRecoveryTask(this.inFlightTasks.values(), scopeKey);
    const recoveryQueued = this.findRecoveryTask(this.taskQueue, scopeKey);
    const recoveryHeld = this.findRecoveryTask(this.heldTasks.values(), scopeKey);
    if (!recoveryInFlight && !recoveryQueued && !recoveryHeld) return false;

    // Ordinary runnable/held work in this scope is subsumed by the recovery
    // cursor. It must not remain available through the normal release path.
    this.taskQueue = this.taskQueue.filter((queued) => (
      !this.taskHasScope(queued, scopeKey) || this.isRecoveryL1Task(queued)
    ));
    for (const [taskId, held] of this.heldTasks) {
      if (this.taskHasScope(held, scopeKey) && !this.isRecoveryL1Task(held)) {
        this.heldTasks.delete(taskId);
      }
    }

    if (!recoveryInFlight || recoveryHeld) return true;

    // An in-flight recovery may have passed its last DB read. Any queued
    // recovery duplicate is therefore folded into a held dirty successor,
    // never left runnable under the current approval.
    this.taskQueue = this.taskQueue.filter((queued) => !this.taskHasScope(queued, scopeKey));
    for (const [taskId, held] of this.heldTasks) {
      if (this.taskHasScope(held, scopeKey)) this.heldTasks.delete(taskId);
    }
    const rootTaskId = typeof recoveryInFlight.data?.heldRootTaskId === "string"
      ? recoveryInFlight.data.heldRootTaskId
      : recoveryInFlight.id;
    const dirtyId = createHash("sha256").update(scopeKey).digest("hex").slice(0, 24);
    this.heldTasks.set(`L1-recovery-dirty-${dirtyId}`, this.durableTask({
      ...recoveryInFlight,
      id: `L1-recovery-dirty-${dirtyId}`,
      type: "L1",
      data: {
        ...(recoveryInFlight.data ?? {}),
        ...(task.data ?? {}),
        heldRootTaskId: rootTaskId,
        recovery: true,
        recoveryAwaitingApproval: true,
        recoveryBatchLimit: 1,
        recoveryDirtyAfterInFlight: true,
        retryCount: 0,
      },
      createdAt: task.createdAt,
    }));
    return true;
  }

  /** Keep at most one approved recovery token runnable per exact scope. */
  private enforceQueuedRecoveryFences(): void {
    const selectedByScope = new Map<string, TaskPayload>();
    for (const task of this.taskQueue) {
      if (!this.isRecoveryL1Task(task)) continue;
      const scopeKey = this.l1ScopeKey(task)!;
      const current = selectedByScope.get(scopeKey);
      if (!current || this.preferRecoveryRetry(task, current)) selectedByScope.set(scopeKey, task);
    }
    if (selectedByScope.size === 0) return;
    this.taskQueue = this.taskQueue.filter((task) => {
      const scopeKey = this.l1ScopeKey(task);
      if (!scopeKey) return true;
      const selected = selectedByScope.get(scopeKey);
      if (!selected) return true;
      return this.isRecoveryL1Task(task) && task.id === selected.id;
    });
  }

  private preferRecoveryRetry(candidate: TaskPayload, current: TaskPayload): boolean {
    const candidateRetryRaw = Number(candidate.data?.retryCount ?? 0);
    const currentRetryRaw = Number(current.data?.retryCount ?? 0);
    const candidateRetry = Number.isSafeInteger(candidateRetryRaw) ? candidateRetryRaw : 0;
    const currentRetry = Number.isSafeInteger(currentRetryRaw) ? currentRetryRaw : 0;
    if (candidateRetry !== currentRetry) return candidateRetry > currentRetry;
    if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
    return candidate.id.localeCompare(current.id) > 0;
  }

  private normalizeRecoveryHeldTask(task: TaskPayload): TaskPayload {
    const durable = this.durableTask(task);
    durable.type = "L1";
    const rawBatchLimit = Number(durable.data?.recoveryBatchLimit ?? 1);
    const recoveryBatchLimit = Number.isFinite(rawBatchLimit)
      ? Math.max(0, Math.min(1, Math.trunc(rawBatchLimit)))
      : 1;
    durable.data = {
      ...(durable.data ?? {}),
      recovery: true,
      recoveryAwaitingApproval: true,
      recoveryBatchLimit,
    };
    return durable;
  }

  private reconcileDurableTasks(
    queuedTasks: readonly TaskPayload[],
    inFlightTasks: readonly TaskPayload[],
    heldTasks: readonly TaskPayload[],
  ): { queued: TaskPayload[]; held: Map<string, TaskPayload> } {
    const heldWithoutScope = new Map<string, TaskPayload>();
    const heldByScope = new Map<string, TaskPayload>();
    for (const task of heldTasks) {
      if (!this.isTaskPayload(task)) continue;
      const scopeKey = this.l1ScopeKey(task);
      if (!scopeKey) {
        if (!heldWithoutScope.has(task.id)) heldWithoutScope.set(task.id, this.durableTask(task));
        continue;
      }
      const current = heldByScope.get(scopeKey);
      if (!current
        || (this.isRecoveryL1Task(task) && !this.isRecoveryL1Task(current))
        || (this.isRecoveryL1Task(task) === this.isRecoveryL1Task(current)
          && this.preferRecoveryRetry(task, current))) {
        heldByScope.set(scopeKey, this.durableTask(task));
      }
    }

    const recoveryQueuedByScope = new Map<string, TaskPayload>();
    for (const task of queuedTasks) {
      if (!this.isTaskPayload(task) || !this.isRecoveryL1Task(task)) continue;
      const scopeKey = this.l1ScopeKey(task)!;
      const current = recoveryQueuedByScope.get(scopeKey);
      if (!current || this.preferRecoveryRetry(task, current)) {
        recoveryQueuedByScope.set(scopeKey, task);
      }
    }

    const recoveryInFlightByScope = new Map<string, TaskPayload>();
    for (const task of inFlightTasks) {
      if (!this.isTaskPayload(task) || !this.isRecoveryL1Task(task)) continue;
      const scopeKey = this.l1ScopeKey(task)!;
      const current = recoveryInFlightByScope.get(scopeKey);
      if (!current || this.preferRecoveryRetry(task, current)) {
        recoveryInFlightByScope.set(scopeKey, task);
      }
    }
    for (const [scopeKey, task] of recoveryInFlightByScope) {
      const existingHeld = heldByScope.get(scopeKey);
      if (existingHeld) {
        heldByScope.set(scopeKey, this.normalizeRecoveryHeldTask(existingHeld));
        continue;
      }
      const queuedRetry = recoveryQueuedByScope.get(scopeKey);
      const candidate = queuedRetry && this.preferRecoveryRetry(queuedRetry, task)
        ? queuedRetry
        : task;
      heldByScope.set(scopeKey, this.normalizeRecoveryHeldTask(candidate));
    }

    // A held recovery remains the fail-closed winner. A queued recovery is an
    // already-approved token, so it subsumes an ordinary held/queued trigger
    // in the same scope and remains the only runnable L1 token.
    for (const [scopeKey, queuedRecovery] of recoveryQueuedByScope) {
      if (recoveryInFlightByScope.has(scopeKey)) continue;
      const existingHeld = heldByScope.get(scopeKey);
      if (existingHeld && this.isRecoveryL1Task(existingHeld)) {
        heldByScope.set(scopeKey, this.normalizeRecoveryHeldTask(existingHeld));
      } else if (existingHeld) {
        heldByScope.delete(scopeKey);
      } else {
        recoveryQueuedByScope.set(scopeKey, this.normalizeRecoveryHeldTask(queuedRecovery));
      }
    }

    const held = new Map<string, TaskPayload>(heldWithoutScope);
    for (const task of heldByScope.values()) {
      if (!held.has(task.id)) held.set(task.id, this.durableTask(task));
    }

    const runnable = new Map<string, TaskPayload>();
    for (const task of queuedTasks) {
      if (!this.isTaskPayload(task) || held.has(task.id)) continue;
      const scopeKey = this.l1ScopeKey(task);
      if (scopeKey && heldByScope.has(scopeKey)) continue;
      const recoveryQueued = scopeKey ? recoveryQueuedByScope.get(scopeKey) : undefined;
      if (recoveryQueued && recoveryQueued.id !== task.id) continue;
      if (recoveryQueued && !this.isRecoveryL1Task(task)) continue;
      if (!runnable.has(task.id)) runnable.set(task.id, this.durableTask(task));
    }
    for (const task of inFlightTasks) {
      if (!this.isTaskPayload(task) || this.isRecoveryL1Task(task) || held.has(task.id)) continue;
      const scopeKey = this.l1ScopeKey(task);
      if (scopeKey && (heldByScope.has(scopeKey) || recoveryQueuedByScope.has(scopeKey))) continue;
      if (!runnable.has(task.id)) runnable.set(task.id, this.durableTask(task));
    }
    const queued = Array.from(runnable.values());
    queued.sort((a, b) => (a.priority - b.priority) || (a.createdAt - b.createdAt));
    return { queued, held };
  }

  private sortTaskQueue(): void {
    this.taskQueue.sort((a, b) => (a.priority - b.priority) || (a.createdAt - b.createdAt));
  }

  private buildSnapshot(): LocalStateSnapshot {
    return {
      schemaVersion: 1,
      savedAt: new Date().toISOString(),
      sessionStates: Array.from(this.sessionStates.entries()),
      buffers: Array.from(this.buffers.entries()),
      timers: Array.from(this.timers.entries()).map(([key, timer]) => [
        key,
        { member: timer.member, fireAtMs: timer.fireAtMs },
      ]),
      queuedTasks: this.taskQueue.map((task) => this.durableTask(task)),
      inFlightTasks: Array.from(this.inFlightTasks.values()).map((task) => this.durableTask(task)),
      heldTasks: Array.from(this.heldTasks.values()).map((task) => this.durableTask(task)),
      appliedRecoveryManifests: Array.from(this.appliedRecoveryManifests).sort(),
      notifiedConversationIds: Array.from(this.notifiedConversationIds),
      releaseOperations: Array.from(this.releaseOperations.values())
        .sort((a, b) => a.releaseId.localeCompare(b.releaseId)),
      downstreamRecoveryFences: Array.from(this.downstreamRecoveryFences.values())
        .sort((a, b) => this.downstreamRecoveryFenceKey(a).localeCompare(this.downstreamRecoveryFenceKey(b))),
    };
  }

  /**
   * Synchronous atomic replace is deliberate: enqueue/lease/ack must not
   * return before their durable state is visible to the next process.
   */
  private persistSnapshot(): void {
    // stop() does not join every in-flight worker callback. Once destroy has
    // committed its reconciled snapshot, any late mutation must fail instead
    // of overwriting that durable recovery token/fence with cleared maps.
    if (this.destroyed) throw new Error("LocalStateBackend is destroyed");
    // Establish the permanent downstream fence in the same durable transition
    // that first records a recovery task as held, queued, or in-flight.
    this.deriveDownstreamRecoveryFences();
    if (!this.persistencePath) return;
    mkdirSync(dirname(this.persistencePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.persistencePath}.tmp-${process.pid}`;
    writeFileSync(tmpPath, `${JSON.stringify(this.buildSnapshot(), null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, this.persistencePath);
    chmodSync(this.persistencePath, 0o600);
  }

  private armTimerHandle(key: string, timer: InternalTimer): void {
    if (!this.onTimerExpired || this.destroyed) return;
    const delay = Math.max(0, timer.fireAtMs - Date.now());
    timer.handle = setTimeout(() => {
      timer.handle = undefined;
      void this.promoteExpiredTimer(key, timer);
    }, delay);
    timer.handle.unref();
  }

  private async promoteExpiredTimer(key: string, timer: InternalTimer): Promise<void> {
    if (this.destroyed || this.timers.get(key) !== timer || !this.onTimerExpired) return;
    let task: TaskPayload | null | void;
    try {
      task = await this.onTimerExpired({
        instanceId: key.slice(0, Math.max(0, key.length - timer.member.length - 1)),
        member: timer.member,
        fireAtMs: timer.fireAtMs,
      });
    } catch (error) {
      if (this.timers.get(key) === timer && !this.destroyed) {
        timer.fireAtMs = Date.now() + 1000;
        try { this.persistSnapshot(); } catch { /* expired timer remains durable */ }
        this.armTimerHandle(key, timer);
      }
      console.error(`[local-state] Failed to build task for expired timer ${key}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.destroyed || this.timers.get(key) !== timer) return;

    const previousQueue = this.taskQueue.slice();
    const previousHeld = new Map(this.heldTasks);
    this.timers.delete(key);
    if (task) {
      if (!this.isTaskPayload(task)) {
        this.timers.set(key, timer);
        timer.fireAtMs = Date.now() + 1000;
        try { this.persistSnapshot(); } catch { /* expired timer remains durable */ }
        this.armTimerHandle(key, timer);
        console.error(`[local-state] Timer callback returned an invalid task for ${key}`);
        return;
      }
      const coalesced = this.coalesceBehindRecoveryFence(task);
      if (!coalesced
        && !this.taskQueue.some((queued) => queued.id === task.id)
        && !this.inFlightTasks.has(task.id)
        && !this.heldTasks.has(task.id)) {
        this.taskQueue.push(this.durableTask(task));
        this.sortTaskQueue();
      }
    }
    try {
      // One atomic snapshot replaces the timer with its runnable task. If a
      // previous process died after persisting both, deterministic task IDs
      // make this promotion a de-duplicating timer deletion.
      this.persistSnapshot();
    } catch (error) {
      this.taskQueue = previousQueue;
      this.heldTasks = previousHeld;
      this.timers.set(key, timer);
      timer.fireAtMs = Date.now() + 1000;
      try { this.persistSnapshot(); } catch { /* old on-disk timer is still replayable */ }
      this.armTimerHandle(key, timer);
      console.error(`[local-state] Failed to promote expired timer ${key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Preserve the original snapshot/task IDs. Claim metadata is process-only:
  // after a crash initialize() reconciles all leases from the durable snapshot.
  private leaseNextTask(ownerId: string): TaskPayload | null {
    const task = this.taskQueue.shift();
    if (!task) return null;
    const leased = { ...this.durableTask(task), _msgId: task.id, _ownerId: ownerId, _stream: "local" };
    this.inFlightTasks.set(task.id, { ...leased, _claimedAt: Date.now() });
    return leased;
  }

  // ═══ Buffer ═══

  async appendBuffer(instanceId: string, sessionId: string, message: string, teamId?: string, agentId?: string): Promise<void> {
    const key = this.k(instanceId, sessionId, teamId, agentId);
    let buf = this.buffers.get(key);
    if (!buf) { buf = []; this.buffers.set(key, buf); }
    buf.push(message);
    this.persistSnapshot();
  }

  async drainBuffer(instanceId: string, sessionId: string, teamId?: string, agentId?: string): Promise<string[]> {
    const key = this.k(instanceId, sessionId, teamId, agentId);
    const buf = this.buffers.get(key);
    if (!buf || buf.length === 0) return [];
    const drained = buf.splice(0);
    this.buffers.delete(key);
    this.persistSnapshot();
    return drained;
  }

  async getBufferLength(instanceId: string, sessionId: string, teamId?: string, agentId?: string): Promise<number> {
    return this.buffers.get(this.k(instanceId, sessionId, teamId, agentId))?.length ?? 0;
  }

  // ═══ Session State ═══

  async getSessionState(instanceId: string, sessionId: string, teamId?: string, agentId?: string): Promise<PipelineSessionState | null> {
    return this.sessionStates.get(this.k(instanceId, sessionId, teamId, agentId)) ?? null;
  }

  async updateSessionState(instanceId: string, sessionId: string, patch: Partial<PipelineSessionState>, teamId?: string, agentId?: string): Promise<void> {
    const key = this.k(instanceId, sessionId, teamId, agentId);
    const current = this.sessionStates.get(key) ?? { ...DEFAULT_PIPELINE_STATE, last_active_time: Date.now() };
    this.sessionStates.set(key, { ...current, ...patch });
    this.persistSnapshot();
  }

  async deleteSessionState(instanceId: string, sessionId: string, teamId?: string, agentId?: string): Promise<void> {
    const key = this.k(instanceId, sessionId, teamId, agentId);
    this.sessionStates.delete(key);
    this.buffers.delete(key);
    this.persistSnapshot();
  }

  async listActiveSessions(instanceId: string): Promise<string[]> {
    const prefix = `${instanceId}:`;
    const sessions: string[] = [];
    for (const key of this.sessionStates.keys()) {
      if (key.startsWith(prefix)) {
        // key format: {inst}:{tid}:{aid}:{sess}  → 取最后一段作为 sessionId
        const parts = key.split(":");
        if (parts.length >= 4) sessions.push(parts.slice(3).join(":"));
      }
    }
    return sessions;
  }

  // ═══ Timer ═══

  async setTimer(instanceId: string, member: string, fireAtMs: number): Promise<void> {
    const key = `${instanceId}:${member}`;
    const existing = this.timers.get(key);
    if (existing?.handle) clearTimeout(existing.handle);

    const timer: InternalTimer = { member, fireAtMs };
    this.timers.set(key, timer);
    this.persistSnapshot();
    this.armTimerHandle(key, timer);
  }

  async setTimerIfEarlier(instanceId: string, member: string, fireAtMs: number): Promise<boolean> {
    const existing = this.timers.get(`${instanceId}:${member}`);
    if (existing && fireAtMs >= existing.fireAtMs) return false;
    await this.setTimer(instanceId, member, fireAtMs);
    return true;
  }

  async removeTimer(instanceId: string, member: string): Promise<void> {
    const key = `${instanceId}:${member}`;
    const existing = this.timers.get(key);
    if (existing?.handle) clearTimeout(existing.handle);
    this.timers.delete(key);
    this.persistSnapshot();
  }

  async getExpiredTimers(instanceId: string, nowMs: number): Promise<TimerEntry[]> {
    const prefix = `${instanceId}:`;
    const expired: TimerEntry[] = [];
    for (const [key, timer] of this.timers) {
      if (key.startsWith(prefix) && timer.fireAtMs <= nowMs) {
        expired.push({ instanceId, member: timer.member, fireAtMs: timer.fireAtMs });
      }
    }
    for (const entry of expired) {
      const key = `${instanceId}:${entry.member}`;
      const t = this.timers.get(key);
      if (t?.handle) clearTimeout(t.handle);
      this.timers.delete(key);
    }
    if (expired.length > 0) this.persistSnapshot();
    return expired;
  }

  // ═══ Task Queue ═══

  async enqueueTask(task: TaskPayload): Promise<void> {
    this.enqueueTaskPayload(task);
  }

  // Replacement and insertion share one synchronous snapshot boundary. A
  // waiting consumer must not see the replacement before the rename succeeds.
  private enqueueTaskPayload(task: TaskPayload, replaceId?: string): void {
    if (this.destroyed) throw new Error("LocalStateBackend is destroyed");
    const previousQueue = this.taskQueue.slice();
    const previousHeld = new Map(this.heldTasks);
    const previousInFlight = new Map(this.inFlightTasks);
    const waiter = this.consumeWaiters[0];
    let leased: TaskPayload | null = null;
    try {
      if (replaceId !== undefined) this.inFlightTasks.delete(replaceId);
      if (!this.coalesceBehindRecoveryFence(task)
        && !this.taskQueue.some((queued) => queued.id === task.id)
        && !this.inFlightTasks.has(task.id) && !this.heldTasks.has(task.id)) {
        this.taskQueue.push(this.durableTask(task));
        this.sortTaskQueue();
        this.enforceQueuedRecoveryFences();
        if (waiter) leased = this.leaseNextTask(waiter.workerId);
      }
      this.persistSnapshot();
    } catch (error) {
      this.taskQueue = previousQueue;
      this.heldTasks = previousHeld;
      this.inFlightTasks = previousInFlight;
      throw error;
    }
    if (waiter && leased) {
      this.consumeWaiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(leased);
    }
  }

  async consumeTask(workerId: string, blockMs?: number): Promise<TaskPayload | null> {
    if (this.taskQueue.length > 0) {
      this.enforceQueuedRecoveryFences();
      const leased = this.leaseNextTask(workerId);
      try {
        this.persistSnapshot();
      } catch (error) {
        if (leased) {
          this.inFlightTasks.delete(leased.id);
          this.taskQueue.unshift(this.durableTask(leased));
        }
        throw error;
      }
      return leased;
    }
    if (!blockMs || blockMs <= 0) return null;

    return new Promise<TaskPayload | null>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.consumeWaiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.consumeWaiters.splice(idx, 1);
        resolve(null);
      }, blockMs);
      timer.unref();
      this.consumeWaiters.push({ workerId, resolve, timer });
    });
  }

  async ackTask(taskId: string): Promise<void> {
    if (this.destroyed) return;
    const leased = this.inFlightTasks.get(taskId);
    if (!leased) return;
    this.inFlightTasks.delete(taskId);
    try {
      this.persistSnapshot();
    } catch (error) {
      this.inFlightTasks.set(taskId, leased);
      throw error;
    }
  }

  async refreshTaskClaim(taskId: string, ownerId: string, idleMs = 0): Promise<boolean> {
    const pending = this.inFlightTasks.get(taskId);
    if (!pending || pending._ownerId !== ownerId) return false;
    pending._claimedAt = Date.now() - Math.max(0, idleMs);
    return true;
  }

  async ackTaskIfOwned(taskId: string, ownerId: string): Promise<boolean> {
    if (this.inFlightTasks.get(taskId)?._ownerId !== ownerId) return false;
    await this.ackTask(taskId);
    return true;
  }

  async replacePendingTask(taskId: string, ownerId: string, replacement: TaskPayload): Promise<boolean> {
    if (this.inFlightTasks.get(taskId)?._ownerId !== ownerId) return false;
    this.enqueueTaskPayload(replacement, taskId);
    return true;
  }

  async claimStaleTasks(workerId: string, minIdleMs: number, count: number): Promise<TaskPayload[]> {
    const claimed: TaskPayload[] = [];
    const now = Date.now();
    for (const pending of this.inFlightTasks.values()) {
      if (claimed.length >= count) break;
      if (now - pending._claimedAt < minIdleMs) continue;
      // Historical replay approval is single-use, even after a lost heartbeat.
      if (this.isRecoveryL1Task(pending)) {
        await this.holdTaskAndAck(this.normalizeRecoveryHeldTask(pending), pending.id);
        continue;
      }
      pending._ownerId = workerId;
      pending._claimedAt = now;
      claimed.push({ ...this.durableTask(pending), _msgId: pending.id, _stream: "local", _ownerId: workerId });
    }
    return claimed;
  }

  async getQueueDepth(): Promise<{ high: number; low: number }> {
    let high = 0, low = 0;
    for (const t of this.taskQueue) { if (t.priority === 0) high++; else low++; }
    return { high, low };
  }

  /**
   * Snapshot of every task currently waiting in `taskQueue` (FIFO + priority order).
   * Returns a shallow copy so callers can safely iterate without holding a
   * reference into our internal array. Tasks already consumed by a worker
   * are NOT included (they live in PipelineWorker.runningTasks instead).
   */
  async listQueuedTasks(): Promise<TaskPayload[]> {
    return this.taskQueue.map((task) => ({ ...task }));
  }

  async holdTask(task: TaskPayload): Promise<void> {
    if (this.destroyed) throw new Error("LocalStateBackend is destroyed");
    const previousQueue = this.taskQueue.slice();
    const previousHeld = new Map(this.heldTasks);
    if (this.coalesceBehindRecoveryFence(task)) {
      try {
        this.persistSnapshot();
      } catch (error) {
        this.taskQueue = previousQueue;
        this.heldTasks = previousHeld;
        throw error;
      }
      return;
    }
    if (this.isRecoveryL1Task(task)) {
      const scopeKey = this.l1ScopeKey(task)!;
      this.taskQueue = this.taskQueue.filter((queued) => !this.taskHasScope(queued, scopeKey));
      for (const [taskId, held] of this.heldTasks) {
        if (this.taskHasScope(held, scopeKey)) this.heldTasks.delete(taskId);
      }
      this.heldTasks.set(task.id, this.normalizeRecoveryHeldTask(task));
      try {
        this.persistSnapshot();
      } catch (error) {
        this.taskQueue = previousQueue;
        this.heldTasks = previousHeld;
        throw error;
      }
      return;
    }
    if (this.taskQueue.some((queued) => queued.id === task.id)
      || this.inFlightTasks.has(task.id)
      || this.heldTasks.has(task.id)) {
      return;
    }
    this.heldTasks.set(task.id, this.durableTask(task));
    this.persistSnapshot();
  }

  async holdTaskAndAck(task: TaskPayload, ackTaskId: string): Promise<void> {
    if (this.destroyed) throw new Error("LocalStateBackend is destroyed");
    const previousQueue = this.taskQueue.slice();
    const previousInFlight = new Map(this.inFlightTasks);
    const previousHeld = new Map(this.heldTasks);
    const ackedTask = this.inFlightTasks.get(ackTaskId);
    if (task._ownerId !== undefined && ackedTask?._ownerId !== task._ownerId) {
      throw new Error("Cannot hold a task after losing its claim");
    }
    const recoverySuccessor = this.isRecoveryL1Task(task)
      || (ackedTask !== undefined && this.isRecoveryL1Task(ackedTask));
    if (recoverySuccessor) {
      const normalized = this.normalizeRecoveryHeldTask({ ...task, type: "L1" });
      const scopeKey = this.l1ScopeKey(normalized)!;
      this.taskQueue = this.taskQueue.filter((queued) => !this.taskHasScope(queued, scopeKey));
      for (const [taskId, held] of this.heldTasks) {
        if (this.taskHasScope(held, scopeKey)) this.heldTasks.delete(taskId);
      }
      this.heldTasks.set(normalized.id, normalized);
    } else if (!this.coalesceBehindRecoveryFence(task)
      && !this.taskQueue.some((queued) => queued.id === task.id)
      && !this.inFlightTasks.has(task.id)
      && !this.heldTasks.has(task.id)) {
      this.heldTasks.set(task.id, this.durableTask(task));
    }
    this.inFlightTasks.delete(ackTaskId);
    try {
      this.persistSnapshot();
    } catch (error) {
      this.taskQueue = previousQueue;
      this.inFlightTasks = previousInFlight;
      this.heldTasks = previousHeld;
      throw error;
    }
  }

  async releaseHeldTasks(options?: ReleaseHeldTasksOptions): Promise<number> {
    if (this.destroyed) throw new Error("LocalStateBackend is destroyed");
    let releaseId: string | undefined;
    if (options?.releaseId !== undefined) {
      if (typeof options.releaseId !== "string"
        || options.releaseId.trim().length === 0
        || options.releaseId.trim().length > 128) {
        throw new Error("releaseId must be a non-empty string of at most 128 characters");
      }
      releaseId = options.releaseId.trim();
    }
    const includeRecovery = options?.includeRecovery === true;
    const recoveryOnly = options?.recoveryOnly === true;
    const maxTasks = Number.isSafeInteger(options?.maxTasks) && Number(options?.maxTasks) > 0
      ? Number(options?.maxTasks)
      : Number.POSITIVE_INFINITY;
    const normalizedMaxTasks = Number.isFinite(maxTasks) ? maxTasks : null;
    const targetScope = options?.targetScope === undefined
      ? undefined
      : this.normalizeRecoveryReleaseTargetScope(options.targetScope);
    const targetScopeKey = targetScope
      ? this.recoveryReleaseTargetScopeKey(targetScope)
      : undefined;
    if (targetScope && (!releaseId
      || !includeRecovery
      || !recoveryOnly
      || normalizedMaxTasks !== 1)) {
      throw new Error(
        "targetScope release requires releaseId, includeRecovery=true, recoveryOnly=true, and maxTasks=1",
      );
    }
    if (releaseId) {
      const previous = this.releaseOperations.get(releaseId);
      if (previous) {
        if (previous.includeRecovery !== includeRecovery
          || previous.recoveryOnly !== recoveryOnly
          || previous.maxTasks !== normalizedMaxTasks
          || !this.sameRecoveryReleaseTargetScope(previous.targetScope, targetScope)) {
          throw new ReleaseOperationConflictError(releaseId);
        }
        return previous.released;
      }
    }
    if (targetScope && targetScopeKey) {
      const matchingHeld = Array.from(this.heldTasks.values()).filter((task) => (
        this.isRecoveryL1Task(task) && this.l1ScopeKey(task) === targetScopeKey
      ));
      if (matchingHeld.length !== 1) {
        throw new RecoveryReleaseTargetError(
          targetScope,
          matchingHeld.length === 0
            ? "no unique held recovery task matches the complete scope"
            : "multiple held recovery tasks match the complete scope",
        );
      }
      const activeRecovery = this.findRecoveryTask(this.taskQueue, targetScopeKey)
        ?? this.findRecoveryTask(this.inFlightTasks.values(), targetScopeKey);
      if (activeRecovery) {
        throw new RecoveryReleaseTargetError(
          targetScope,
          "a recovery task for the scope is already queued or in-flight",
        );
      }
    }
    const previousQueue = this.taskQueue.slice();
    const previousHeld = new Map(this.heldTasks);
    const previousReleaseOperations = new Map(this.releaseOperations);
    let released = 0;
    let changed = false;
    for (const [taskId, task] of this.heldTasks) {
      const isRecovery = this.isRecoveryL1Task(task);
      const scopeKey = this.l1ScopeKey(task);
      if (targetScopeKey && scopeKey !== targetScopeKey) continue;
      if (!isRecovery && scopeKey) {
        const fenced = this.findRecoveryTask(this.taskQueue, scopeKey)
          ?? this.findRecoveryTask(this.inFlightTasks.values(), scopeKey)
          ?? Array.from(this.heldTasks.values()).find((held) => (
            held.id !== taskId
            && this.isRecoveryL1Task(held)
            && this.taskHasScope(held, scopeKey)
          ));
        if (fenced) {
          this.heldTasks.delete(taskId);
          changed = true;
          continue;
        }
      }
      if (isRecovery && !includeRecovery) continue;
      if (recoveryOnly && !isRecovery) continue;
      if (released >= maxTasks) break;
      this.heldTasks.delete(taskId);
      changed = true;
      if (!this.taskQueue.some((queued) => queued.id === taskId) && !this.inFlightTasks.has(taskId)) {
        if (isRecovery && scopeKey) {
          this.taskQueue = this.taskQueue.filter((queued) => !this.taskHasScope(queued, scopeKey));
          this.taskQueue.push(this.normalizeRecoveryHeldTask(task));
        } else {
          this.taskQueue.push(this.durableTask(task));
        }
        released++;
      }
    }
    if (releaseId) {
      this.releaseOperations.set(releaseId, {
        releaseId,
        includeRecovery,
        recoveryOnly,
        maxTasks: normalizedMaxTasks,
        ...(targetScope ? { targetScope: { ...targetScope } } : {}),
        released,
        completedAt: new Date().toISOString(),
      });
    }
    if (changed || releaseId) {
      this.enforceQueuedRecoveryFences();
      this.sortTaskQueue();
      try {
        this.persistSnapshot();
      } catch (error) {
        this.taskQueue = previousQueue;
        this.heldTasks = previousHeld;
        this.releaseOperations = previousReleaseOperations;
        throw error;
      }
    }
    return released;
  }

  async listHeldTasks(): Promise<TaskPayload[]> {
    return Array.from(this.heldTasks.values()).map((task) => ({
      ...task,
      data: task.data ? { ...task.data } : undefined,
    }));
  }

  async markDownstreamRecoveryFence(instanceId: string, teamId?: string, agentId?: string): Promise<void> {
    if (this.destroyed) throw new Error("LocalStateBackend is destroyed");
    const scope = this.normalizeDownstreamRecoveryFence(instanceId, teamId, agentId);
    const key = this.downstreamRecoveryFenceKey(scope);
    if (this.downstreamRecoveryFences.has(key)) return;
    this.downstreamRecoveryFences.set(key, scope);
    try {
      this.persistSnapshot();
    } catch (error) {
      // Keep the in-memory gate fail-closed. If the process restarts, the
      // still-durable recovery task will derive the fence again on initialize.
      throw error;
    }
  }

  async hasDownstreamRecoveryFence(instanceId: string, teamId?: string, agentId?: string): Promise<boolean> {
    // A late worker callback must never begin L2/L3 work after destroy has
    // committed and cleared the rest of the in-memory backend state.
    if (this.destroyed) return true;
    const scope = this.normalizeDownstreamRecoveryFence(instanceId, teamId, agentId);
    if (this.downstreamRecoveryFences.has(this.downstreamRecoveryFenceKey(scope))) return true;
    for (const fenced of this.downstreamRecoveryFences.values()) {
      if (fenced.instanceId !== instanceId) continue;
      // Missing identity on either the durable fence or the queried task is
      // treated as a wildcard. Legacy ambiguity must over-block, never bypass.
      if (!teamId || !agentId || !fenced.teamId || !fenced.agentId) return true;
      if (fenced.teamId === teamId && fenced.agentId === agentId) return true;
    }
    return false;
  }

  async listDownstreamRecoveryFences(): Promise<DownstreamRecoveryFenceScope[]> {
    return Array.from(this.downstreamRecoveryFences.values())
      .map((scope) => ({ ...scope }))
      .sort((a, b) => this.downstreamRecoveryFenceKey(a).localeCompare(this.downstreamRecoveryFenceKey(b)));
  }

  // ═══ Lock ═══

  private cleanExpiredLocks(): void {
    const now = Date.now();
    for (const [key, lock] of this.locks) {
      if (lock.expireAt <= now) this.locks.delete(key);
    }
  }

  async acquireLock(key: string, ownerId: string, ttlMs: number): Promise<boolean> {
    this.cleanExpiredLocks();
    const existing = this.locks.get(key);
    if (existing && existing.expireAt > Date.now()) return false;
    this.locks.set(key, { ownerId, expireAt: Date.now() + ttlMs });
    return true;
  }

  async renewLock(key: string, ownerId: string, ttlMs: number): Promise<boolean> {
    const existing = this.locks.get(key);
    if (!existing || existing.ownerId !== ownerId) return false;
    existing.expireAt = Date.now() + ttlMs;
    return true;
  }

  async releaseLock(key: string, ownerId: string): Promise<void> {
    const existing = this.locks.get(key);
    if (existing && existing.ownerId === ownerId) this.locks.delete(key);
  }

  // ═══ Atomic Capture ═══

  async captureAtomic(params: CaptureAtomicParams): Promise<CaptureAtomicResult> {
    const { instanceId, sessionId, teamId, agentId, messageJson, threshold, fireAtMs, timerMember, taskPayload, nowMs, rounds } = params;
    const stateKey = this.k(instanceId, sessionId, teamId, agentId);
    let effectiveRounds = rounds;
    let newlyRecordedNotificationIds: string[] = [];
    if (params.notificationIds?.length) {
      const unseenIds = [...new Set(params.notificationIds
        .filter((id) => typeof id === "string" && id.length > 0)
        .map((id) => `${stateKey}\0${id}`))]
        .filter((id) => !this.notifiedConversationIds.has(id));
      if (unseenIds.length === 0) {
        return {
          triggered: false,
          conversationCount: this.sessionStates.get(stateKey)?.conversation_count ?? 0,
        };
      }
      effectiveRounds = unseenIds.length;
      newlyRecordedNotificationIds = unseenIds;
      for (const id of unseenIds) this.notifiedConversationIds.add(id);
      while (this.notifiedConversationIds.size > LocalStateBackend.MAX_NOTIFICATION_IDS) {
        const oldest = this.notifiedConversationIds.values().next().value as string | undefined;
        if (!oldest) break;
        this.notifiedConversationIds.delete(oldest);
      }
    }

    if (messageJson) {
      const bufferKey = this.k(instanceId, sessionId, teamId, agentId);
      let buffer = this.buffers.get(bufferKey);
      if (!buffer) {
        buffer = [];
        this.buffers.set(bufferKey, buffer);
      }
      buffer.push(messageJson);
    }

    let state = this.sessionStates.get(stateKey);
    if (!state) {
      state = { ...DEFAULT_PIPELINE_STATE, last_active_time: nowMs };
      this.sessionStates.set(stateKey, state);
    }

    state.conversation_count += effectiveRounds;
    state.last_active_time = nowMs;

    if (state.conversation_count >= threshold) {
      const previousQueue = this.taskQueue.slice();
      const previousHeld = new Map(this.heldTasks);
      const coalesced = this.coalesceBehindRecoveryFence(taskPayload);
      let enqueued = false;
      if (!coalesced
        && !this.taskQueue.some((task) => task.id === taskPayload.id)
        && !this.inFlightTasks.has(taskPayload.id)
        && !this.heldTasks.has(taskPayload.id)) {
        this.taskQueue.push(this.durableTask(taskPayload));
        this.sortTaskQueue();
        enqueued = true;
      }
      state.conversation_count = 0;
      const timerKey = `${instanceId}:${timerMember}`;
      const existingTimer = this.timers.get(timerKey);
      if (existingTimer?.handle) clearTimeout(existingTimer.handle);
      this.timers.delete(timerKey);

      let waiter: ConsumeWaiter | undefined;
      let leased: TaskPayload | null = null;
      if (enqueued && this.consumeWaiters.length > 0) {
        waiter = this.consumeWaiters.shift()!;
        clearTimeout(waiter.timer);
        leased = this.leaseNextTask(waiter.workerId);
      }
      try {
        this.persistSnapshot();
      } catch (err) {
        this.taskQueue = previousQueue;
        this.heldTasks = previousHeld;
        if (leased) this.inFlightTasks.delete(leased.id);
        waiter?.resolve(null);
        for (const id of newlyRecordedNotificationIds) this.notifiedConversationIds.delete(id);
        throw err;
      }
      waiter?.resolve(leased);
      return { triggered: true, conversationCount: 0 };
    }

    const timerKey = `${instanceId}:${timerMember}`;
    const existingTimer = this.timers.get(timerKey);
    if (existingTimer?.handle) clearTimeout(existingTimer.handle);
    const timer: InternalTimer = { member: timerMember, fireAtMs };
    this.timers.set(timerKey, timer);
    try {
      this.persistSnapshot();
    } catch (err) {
      for (const id of newlyRecordedNotificationIds) this.notifiedConversationIds.delete(id);
      throw err;
    }
    this.armTimerHandle(timerKey, timer);
    return { triggered: false, conversationCount: state.conversation_count };
  }

  // ═══ Instance Lifecycle ═══

  async purgeInstance(instanceId: string): Promise<{ sessions: number; timers: number; buffers: number }> {
    let sessions = 0;
    let timers = 0;
    let buffers = 0;
    const prefix = `${instanceId}:`;

    // Clear session states
    for (const key of [...this.sessionStates.keys()]) {
      if (key.startsWith(prefix)) {
        this.sessionStates.delete(key);
        sessions++;
      }
    }

    // Clear buffers
    for (const key of [...this.buffers.keys()]) {
      if (key.startsWith(prefix)) {
        this.buffers.delete(key);
        buffers++;
      }
    }

    // Clear timers
    for (const [key, timer] of [...this.timers.entries()]) {
      if (key.startsWith(prefix)) {
        if (timer.handle) clearTimeout(timer.handle);
        this.timers.delete(key);
        timers++;
      }
    }

    // Remove tasks belonging to this instance from the queue
    this.taskQueue = this.taskQueue.filter((t) => t.instanceId !== instanceId);
    for (const [taskId, task] of this.inFlightTasks) {
      if (task.instanceId === instanceId) this.inFlightTasks.delete(taskId);
    }
    for (const [taskId, task] of this.heldTasks) {
      if (task.instanceId === instanceId) this.heldTasks.delete(taskId);
    }
    this.persistSnapshot();

    return { sessions, timers, buffers };
  }

  // ═══ Lifecycle ═══

  async initialize(): Promise<void> {
    if (!this.persistencePath) return;
    if (!existsSync(this.persistencePath)) {
      this.persistSnapshot();
      return;
    }

    let snapshot: LocalStateSnapshot;
    try {
      snapshot = JSON.parse(readFileSync(this.persistencePath, "utf8")) as LocalStateSnapshot;
    } catch (err) {
      throw new Error(
        `[local-state] Cannot parse durable snapshot ${this.persistencePath}: ` +
        (err instanceof Error ? err.message : String(err)),
      );
    }
    if (snapshot?.schemaVersion !== 1
      || !Array.isArray(snapshot.sessionStates)
      || !Array.isArray(snapshot.buffers)
      || !Array.isArray(snapshot.timers)
      || !Array.isArray(snapshot.queuedTasks)
      || !Array.isArray(snapshot.inFlightTasks)
      || (snapshot.heldTasks !== undefined && !Array.isArray(snapshot.heldTasks))
      || (snapshot.appliedRecoveryManifests !== undefined && !Array.isArray(snapshot.appliedRecoveryManifests))
      || (snapshot.notifiedConversationIds !== undefined && !Array.isArray(snapshot.notifiedConversationIds))
      || (snapshot.releaseOperations !== undefined && !Array.isArray(snapshot.releaseOperations))
      || (snapshot.downstreamRecoveryFences !== undefined
        && (!Array.isArray(snapshot.downstreamRecoveryFences)
          || !snapshot.downstreamRecoveryFences.every((scope) => this.isDownstreamRecoveryFenceScope(scope))))) {
      throw new Error(`[local-state] Unsupported or malformed durable snapshot: ${this.persistencePath}`);
    }

    this.sessionStates.clear();
    for (const entry of snapshot.sessionStates) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && entry[1] && typeof entry[1] === "object") {
        this.sessionStates.set(entry[0], entry[1]);
      }
    }

    this.buffers.clear();
    for (const entry of snapshot.buffers) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && Array.isArray(entry[1])) {
        this.buffers.set(entry[0], entry[1].filter((item): item is string => typeof item === "string"));
      }
    }

    this.timers.clear();
    for (const entry of snapshot.timers) {
      const [key, value] = entry;
      if (typeof key === "string" && value && typeof value.member === "string" && Number.isFinite(value.fireAtMs)) {
        this.timers.set(key, { member: value.member, fireAtMs: value.fireAtMs });
      }
    }

    // Ordinary leased work is replayed after a crash. Recovery L1 is stricter:
    // it may have committed its approved batch immediately before the crash,
    // so an isolated in-flight item must return to held for a new approval.
    // The shared reconciler also collapses any same-scope queued retry into
    // held and handles graceful shutdown with the same rule.
    const reconciled = this.reconcileDurableTasks(
      snapshot.queuedTasks,
      snapshot.inFlightTasks,
      snapshot.heldTasks ?? [],
    );
    this.taskQueue = reconciled.queued;
    this.inFlightTasks.clear();
    this.heldTasks = reconciled.held;
    this.downstreamRecoveryFences.clear();
    for (const rawScope of snapshot.downstreamRecoveryFences ?? []) {
      const scope = this.normalizeDownstreamRecoveryFence(rawScope.instanceId, rawScope.teamId, rawScope.agentId);
      this.downstreamRecoveryFences.set(this.downstreamRecoveryFenceKey(scope), scope);
    }
    // Backward-compatible upgrade: legacy snapshots and restore manifests have
    // no explicit fence array, so derive it from every pre-reconciliation task
    // state. Never infer from ordinary work.
    this.deriveDownstreamRecoveryFencesFromTasks(snapshot.queuedTasks);
    this.deriveDownstreamRecoveryFencesFromTasks(snapshot.inFlightTasks);
    this.deriveDownstreamRecoveryFencesFromTasks(snapshot.heldTasks ?? []);
    this.appliedRecoveryManifests = new Set(
      (snapshot.appliedRecoveryManifests ?? [])
        .filter((value): value is string => typeof value === "string" && value.length > 0),
    );
    this.notifiedConversationIds = new Set(
      (snapshot.notifiedConversationIds ?? [])
        .filter((value): value is string => typeof value === "string" && value.length > 0)
        .slice(-LocalStateBackend.MAX_NOTIFICATION_IDS),
    );
    this.releaseOperations.clear();
    for (const operation of snapshot.releaseOperations ?? []) {
      if (!this.isReleaseOperationRecord(operation) || this.releaseOperations.has(operation.releaseId)) {
        throw new Error(`[local-state] Malformed or duplicate release operation: ${this.persistencePath}`);
      }
      this.releaseOperations.set(operation.releaseId, {
        ...operation,
        ...(operation.targetScope ? { targetScope: { ...operation.targetScope } } : {}),
      });
    }
    this.persistSnapshot();

    for (const [key, timer] of this.timers) this.armTimerHandle(key, timer);
  }

  async destroy(): Promise<void> {
    // A graceful SIGTERM must obey the same recovery approval gate as an
    // abrupt restart. Ordinary leases return to runnable; any recovery scope
    // with an active lease is collapsed to one held task, including a newer
    // queued retry that may coexist in the enqueue-before-ACK crash window.
    const reconciled = this.reconcileDurableTasks(
      this.taskQueue,
      Array.from(this.inFlightTasks.values()),
      Array.from(this.heldTasks.values()),
    );
    this.taskQueue = reconciled.queued;
    this.heldTasks = reconciled.held;
    this.inFlightTasks.clear();
    for (const [, timer] of this.timers) { if (timer.handle) clearTimeout(timer.handle); }
    for (const w of this.consumeWaiters) { clearTimeout(w.timer); w.resolve(null); }
    this.consumeWaiters = [];
    this.persistSnapshot();
    this.destroyed = true;
    this.sessionStates.clear();
    this.buffers.clear();
    this.timers.clear();
    this.taskQueue = [];
    this.heldTasks.clear();
    this.appliedRecoveryManifests.clear();
    this.notifiedConversationIds.clear();
    this.releaseOperations.clear();
    // Intentionally retain downstreamRecoveryFences after destroy so late
    // in-flight worker callbacks remain fail-closed while this object drains.
    this.locks.clear();
  }

  getSnapshot() {
    return {
      sessions: this.sessionStates.size,
      buffers: this.buffers.size,
      timers: this.timers.size,
      queue: this.taskQueue.length,
      inFlight: this.inFlightTasks.size,
      held: this.heldTasks.size,
      notifiedConversationIds: this.notifiedConversationIds.size,
      releaseOperations: this.releaseOperations.size,
      downstreamRecoveryFences: this.downstreamRecoveryFences.size,
      locks: this.locks.size,
    };
  }
}
