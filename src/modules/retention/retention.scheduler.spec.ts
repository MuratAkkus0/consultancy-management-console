import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("retention scheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("../../lib/logger.js");
    vi.doUnmock("./retention.service.js");
  });

  it("runs once on start and then daily, passing the abort signal", async () => {
    vi.resetModules();
    const log = {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    vi.doMock("../../lib/logger.js", () => ({ logger: { child: () => log } }));
    const runRetentionPurge = vi.fn().mockResolvedValue({});
    vi.doMock("./retention.service.js", () => ({ runRetentionPurge }));
    const { startRetentionWorker, stopRetentionWorker } =
      await import("./retention.scheduler.js");

    startRetentionWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(runRetentionPurge).toHaveBeenCalledTimes(1);
    expect(runRetentionPurge.mock.calls[0]![0].signal).toBeInstanceOf(
      AbortSignal,
    );
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(runRetentionPurge).toHaveBeenCalledTimes(2);
    expect(await stopRetentionWorker()).toBe(true);
  });
});
