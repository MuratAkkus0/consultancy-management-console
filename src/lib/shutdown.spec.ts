import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createShutdown, type ShutdownDeps } from "./shutdown.js";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

const makeDeps = () => {
  const calls: string[] = [];
  const step = (name: string) => (): Promise<void> => {
    calls.push(name);
    return Promise.resolve();
  };
  const deps = {
    log: { info: vi.fn(), error: vi.fn() },
    stopAccepting: vi.fn(step("stopAccepting")),
    stopWorkers: vi.fn(step("stopWorkers")),
    closeSocket: vi.fn(step("closeSocket")),
    closeRedis: vi.fn(step("closeRedis")),
    closeDb: vi.fn(step("closeDb")),
    exit: vi.fn((code: number) => {
      calls.push(`exit:${code}`);
    }),
    timeoutMs: 20_000,
  } satisfies ShutdownDeps;
  return { deps, calls };
};

describe("createShutdown", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops accepting, stops workers, closes socket.io, Redis and the DB, then exits 0", async () => {
    const { deps, calls } = makeDeps();
    const { shutdown } = createShutdown(deps);

    await shutdown("SIGTERM");

    expect(calls).toEqual([
      "stopAccepting",
      "stopWorkers",
      "closeSocket",
      "closeRedis",
      "closeDb",
      "exit:0",
    ]);
    expect(deps.log.info).toHaveBeenCalledWith(
      { signal: "SIGTERM" },
      "shutting down",
    );
    expect(deps.log.info).toHaveBeenCalledWith("shutdown complete");
  });

  it("waits for in-flight HTTP requests only after socket.io is closed", async () => {
    const { deps, calls } = makeDeps();
    let drain!: () => void;
    deps.stopAccepting.mockImplementation(() => {
      calls.push("stopAccepting");
      return new Promise<void>((resolve) => (drain = resolve));
    });
    const { shutdown } = createShutdown(deps);

    const done = shutdown("SIGTERM");
    await flush();
    // Workers and sockets are already stopped while a request is still open.
    expect(calls).toEqual(["stopAccepting", "stopWorkers", "closeSocket"]);

    drain();
    await done;
    expect(calls.slice(3)).toEqual(["closeRedis", "closeDb", "exit:0"]);
  });

  it("keeps the DB open until the workers have stopped", async () => {
    const { deps, calls } = makeDeps();
    let finishWorkers!: () => void;
    deps.stopWorkers.mockImplementation(() => {
      calls.push("stopWorkers");
      return new Promise<void>((resolve) => (finishWorkers = resolve));
    });
    const { shutdown } = createShutdown(deps);

    const done = shutdown("SIGINT");
    await flush();
    expect(deps.closeSocket).not.toHaveBeenCalled();
    expect(deps.closeDb).not.toHaveBeenCalled();

    finishWorkers();
    await done;
    expect(deps.exit).toHaveBeenCalledWith(0);
  });

  it("runs only once when a second signal arrives", async () => {
    const { deps } = makeDeps();
    const { shutdown, isShuttingDown } = createShutdown(deps);

    expect(isShuttingDown()).toBe(false);
    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);

    expect(isShuttingDown()).toBe(true);
    expect(deps.closeDb).toHaveBeenCalledOnce();
    expect(deps.exit).toHaveBeenCalledOnce();
  });

  it("exits 1 when a step fails", async () => {
    const { deps } = makeDeps();
    const err = new Error("pool already ended");
    deps.closeDb.mockRejectedValueOnce(err);
    const { shutdown } = createShutdown(deps);

    await shutdown("SIGTERM");

    expect(deps.log.error).toHaveBeenCalledWith({ err }, "shutdown failed");
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("exits 1 when the HTTP server fails to close, without an unhandled rejection", async () => {
    const { deps } = makeDeps();
    const err = new Error("close failed");
    // Rejects while stopWorkers is still being awaited.
    deps.stopAccepting.mockRejectedValueOnce(err);
    let finishWorkers!: () => void;
    deps.stopWorkers.mockImplementation(
      () => new Promise<void>((resolve) => (finishWorkers = resolve)),
    );
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const { shutdown } = createShutdown(deps);

    try {
      const done = shutdown("SIGTERM");
      await flush();
      await flush();
      finishWorkers();
      await done;
    } finally {
      process.off("unhandledRejection", unhandled);
    }

    expect(unhandled).not.toHaveBeenCalled();
    expect(deps.closeDb).not.toHaveBeenCalled();
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("forces exit 1 when a step hangs past the timeout", async () => {
    const { deps } = makeDeps();
    deps.closeDb.mockReturnValueOnce(new Promise<void>(() => undefined));
    const { shutdown } = createShutdown(deps);

    void shutdown("SIGTERM");
    await flush();
    expect(deps.exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20_000);
    expect(deps.log.error).toHaveBeenCalledWith(
      { timeoutMs: 20_000 },
      "forced shutdown",
    );
    expect(deps.exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
