import { describe, expect, it, vi } from "vitest";
import type { IStateBackend } from "../core/state/types.js";
import {
  PipelineWorker,
  type TaskExecutor,
} from "./pipeline-worker.js";

describe("PipelineWorker pause gate", () => {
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
});
