import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deferred = () => {
  let resolve!: (value: number) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const loadScheduler = async () => {
  vi.resetModules();

  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  vi.doMock("../../lib/logger.js", () => ({ logger: { child: () => log } }));

  const processS3DeletionQueue =
    vi.fn<(signal?: AbortSignal) => Promise<number>>();
  vi.doMock("./s3_deletion_worker.service.js", () => ({
    processS3DeletionQueue,
  }));

  const scheduler = await import("./s3_deletion_worker.scheduler.js");
  return { scheduler, processS3DeletionQueue, log };
};

describe("s3 deletion worker scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("../../lib/logger.js");
    vi.doUnmock("./s3_deletion_worker.service.js");
  });

  it("runs once immediately on start and then on every interval", async () => {
    const { scheduler, processS3DeletionQueue } = await loadScheduler();
    processS3DeletionQueue.mockResolvedValue(0);

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1000);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(3);

    await scheduler.stopS3DeletionWorker();
    await vi.advanceTimersByTimeAsync(5000);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(3);
  });

  it("does not start a parallel run while one is still in progress", async () => {
    const { scheduler, processS3DeletionQueue } = await loadScheduler();
    const first = deferred();
    processS3DeletionQueue
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(0);

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(1);

    // Three intervals pass while the first run is still working.
    await vi.advanceTimersByTimeAsync(3000);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(1);

    first.resolve(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(2);

    await scheduler.stopS3DeletionWorker();
  });

  it("logs a failed run and keeps ticking", async () => {
    const { scheduler, processS3DeletionQueue, log } = await loadScheduler();
    const boom = new Error("db down");
    processS3DeletionQueue.mockRejectedValueOnce(boom).mockResolvedValue(0);

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledWith(
      { err: boom },
      "s3 deletion run failed",
    );

    await vi.advanceTimersByTimeAsync(1000);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(2);

    await scheduler.stopS3DeletionWorker();
  });

  it("stop waits for the in-flight run", async () => {
    const { scheduler, processS3DeletionQueue } = await loadScheduler();
    const first = deferred();
    processS3DeletionQueue.mockReturnValueOnce(first.promise);

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });

    let stopped: boolean | undefined;
    const stopping = scheduler
      .stopS3DeletionWorker({ timeoutMs: 5000 })
      .then((result) => (stopped = result));

    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBeUndefined();

    first.resolve(1);
    await stopping;
    expect(stopped).toBe(true);
    expect(processS3DeletionQueue).toHaveBeenCalledTimes(1);
  });

  it("stop gives up after the timeout when a run hangs", async () => {
    const { scheduler, processS3DeletionQueue, log } = await loadScheduler();
    // Never settles.
    processS3DeletionQueue.mockReturnValueOnce(
      new Promise<number>(() => undefined),
    );

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });

    const stopping = scheduler.stopS3DeletionWorker({ timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(500);

    await expect(stopping).resolves.toBe(false);
    expect(log.warn).toHaveBeenCalled();
  });

  it("stop resolves immediately when nothing runs", async () => {
    const { scheduler } = await loadScheduler();
    await expect(scheduler.stopS3DeletionWorker()).resolves.toBe(true);
  });

  it("stop aborts the signal of the in-flight run and waits for it", async () => {
    const { scheduler, processS3DeletionQueue } = await loadScheduler();
    const first = deferred();
    processS3DeletionQueue.mockReturnValueOnce(first.promise);

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });
    const signal = processS3DeletionQueue.mock.calls[0]![0]!;
    expect(signal.aborted).toBe(false);

    let stopped: boolean | undefined;
    const stopping = scheduler
      .stopS3DeletionWorker({ timeoutMs: 5000 })
      .then((result) => (stopped = result));
    expect(signal.aborted).toBe(true);

    // The run is still finishing its batch: stop keeps waiting.
    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBeUndefined();

    first.resolve(50);
    await stopping;
    expect(stopped).toBe(true);
  });

  it("gives every run a fresh, unaborted signal", async () => {
    const { scheduler, processS3DeletionQueue } = await loadScheduler();
    processS3DeletionQueue.mockResolvedValue(0);

    scheduler.startS3DeletionWorker({ intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);

    const [first, second] = processS3DeletionQueue.mock.calls.map((c) => c[0]);
    expect(first).not.toBe(second);
    expect(second?.aborted).toBe(false);

    await scheduler.stopS3DeletionWorker();
  });
});
