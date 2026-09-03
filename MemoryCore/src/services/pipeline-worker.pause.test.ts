import { afterEach, describe, expect, it, vi } from "vitest";
import type { IStateBackend } from "../core/state/types.js";
import {
  PipelineWorker,
  type TaskExecutor,
} from "./pipeline-worker.js";

describe("PipelineWorker pause gate", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not consume tasks when PIPELINE_WORKER_PAUSED is true", async () => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", "true");

    const consumeTask = vi.fn(async () => null);
    const backend = {
      consumeTask,
      releaseLock: vi.fn(async () => undefined),
    } as unknown as IStateBackend;
    const executor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    } satisfies TaskExecutor;
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const worker = new PipelineWorker(
      backend,
      executor,
      { concurrency: 1, pollIntervalMs: 1 },
      logger,
    );

    await worker.start();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(consumeTask).not.toHaveBeenCalled();
    expect(worker.getMetrics().tasksConsumed).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Paused by PIPELINE_WORKER_PAUSED"),
    );

    await worker.stop();
  });

  it.each(["false", "0", "off"])("consumes tasks when PIPELINE_WORKER_PAUSED is %s", async (pauseValue) => {
    vi.stubEnv("PIPELINE_WORKER_PAUSED", pauseValue);
    let delivered = false;
    const consumeTask = vi.fn(async () => {
      if (delivered) {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
        return null;
      }
      delivered = true;
      return {
        id: "l1-running",
        type: "L1" as const,
        instanceId: "default",
        sessionId: "session-running",
        priority: 0,
        data: { instanceId: "default" },
        createdAt: Date.now(),
      };
    });
    const backend = {
      consumeTask,
      acquireLock: vi.fn(async () => true),
      renewLock: vi.fn(async () => true),
      releaseLock: vi.fn(async () => undefined),
      ackTask: vi.fn(async () => undefined),
      updateSessionState: vi.fn(async () => undefined),
    } as unknown as IStateBackend;
    const executor = {
      executeL1: vi.fn(async () => undefined),
      executeL2: vi.fn(async () => undefined),
      executeL3: vi.fn(async () => undefined),
    } satisfies TaskExecutor;
    const worker = new PipelineWorker(backend, executor, {
      concurrency: 1,
      pollIntervalMs: 1,
      lockRenewIntervalMs: 60_000,
    });

    await worker.start();
    for (let i = 0; i < 50 && worker.getMetrics().tasksCompleted === 0; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    expect(executor.executeL1).toHaveBeenCalledTimes(1);
    expect(worker.getMetrics().tasksCompleted).toBe(1);
    await worker.stop();
  });
});
