import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadScheduler = async () => {
  vi.resetModules();

  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  vi.doMock("../../lib/logger.js", () => ({ logger: { child: () => log } }));

  const cleanupPendingUploads = vi.fn();
  vi.doMock("./pending_upload_cleanup.service.js", () => ({
    cleanupPendingUploads,
  }));

  const scheduler = await import("./pending_upload_cleanup.scheduler.js");
  return { scheduler, cleanupPendingUploads, log };
};

describe("pending upload cleanup scheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("../../lib/logger.js");
    vi.doUnmock("./pending_upload_cleanup.service.js");
  });

  it("runs on start, on every interval, and stops on shutdown", async () => {
    const { scheduler, cleanupPendingUploads } = await loadScheduler();
    cleanupPendingUploads.mockResolvedValue({ documents: 0, invoices: 0 });

    scheduler.startPendingUploadCleanup({ intervalMs: 1000 });
    expect(cleanupPendingUploads).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(cleanupPendingUploads).toHaveBeenCalledTimes(2);

    await expect(scheduler.stopPendingUploadCleanup()).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(cleanupPendingUploads).toHaveBeenCalledTimes(2);
  });

  it("logs a failed run and keeps ticking", async () => {
    const { scheduler, cleanupPendingUploads, log } = await loadScheduler();
    const boom = new Error("db down");
    cleanupPendingUploads
      .mockRejectedValueOnce(boom)
      .mockResolvedValue({ documents: 0, invoices: 0 });

    scheduler.startPendingUploadCleanup({ intervalMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(log.error).toHaveBeenCalledWith(
      { err: boom },
      "pending upload cleanup run failed",
    );

    await vi.advanceTimersByTimeAsync(1000);
    expect(cleanupPendingUploads).toHaveBeenCalledTimes(2);

    await scheduler.stopPendingUploadCleanup();
  });

  it("stop waits for the in-flight run", async () => {
    const { scheduler, cleanupPendingUploads } = await loadScheduler();
    let finish!: () => void;
    cleanupPendingUploads.mockReturnValueOnce(
      new Promise<void>((resolve) => (finish = resolve)),
    );

    scheduler.startPendingUploadCleanup({ intervalMs: 1000 });
    let stopped: boolean | undefined;
    const stopping = scheduler
      .stopPendingUploadCleanup({ timeoutMs: 5000 })
      .then((r) => (stopped = r));

    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBeUndefined();

    finish();
    await stopping;
    expect(stopped).toBe(true);
  });
});
