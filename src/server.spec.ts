// src/server.ts wiring: every dependency is mocked (no port, Redis, DB or
// mail server). process.on and process.exit are intercepted so the signal
// handlers are never registered on the test runner's process.
import { afterEach, describe, expect, it, vi } from "vitest";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

type Signal = (signal: NodeJS.Signals) => void;

const loadServer = async ({
  initSocket = () => Promise.resolve(),
  resolveLedgerPath = () => undefined,
}: {
  initSocket?: () => Promise<void>;
  resolveLedgerPath?: () => string | undefined;
} = {}) => {
  vi.resetModules();
  const calls: string[] = [];

  let onListening: (() => void) | undefined;
  const httpServer = {
    listen: vi.fn((_port: number, _host: string, cb: () => void) => {
      calls.push("listen");
      onListening = cb;
    }),
    close: vi.fn((cb: (err?: NodeJS.ErrnoException) => void) => {
      calls.push("server.close");
      if (onListening) {
        cb();
      } else {
        const err: NodeJS.ErrnoException = new Error("Server is not running.");
        err.code = "ERR_SERVER_NOT_RUNNING";
        cb(err);
      }
    }),
  };
  vi.doMock("node:http", () => ({
    default: { createServer: vi.fn(() => httpServer) },
  }));
  vi.doMock("./app.js", () => ({ app: {} }));
  vi.doMock("./config/env.js", () => ({
    env: { APP_PORT: 3001, APP_LISTEN_HOST: "127.0.0.1" },
  }));
  vi.doMock("./config/config.js", () => ({
    config: {
      s3DeletionWorker: { enabled: true, intervalMs: 60_000 },
      pendingUploadCleanup: { enabled: true, intervalMs: 900_000 },
      retention: { enabled: true, intervalMs: 86_400_000 },
    },
  }));

  const log = { info: vi.fn(), error: vi.fn(), fatal: vi.fn() };
  vi.doMock("./lib/logger.js", () => ({ logger: log }));
  vi.doMock("./lib/email/mailer.js", () => ({
    verifyMailer: vi.fn(() => Promise.resolve()),
  }));

  const record = (name: string) => (): Promise<void> => {
    calls.push(name);
    return Promise.resolve();
  };
  const socket = {
    initSocket: vi.fn(initSocket),
    closeSocket: vi.fn(record("io.close")),
    closeRedisClients: vi.fn(record("redis.close")),
  };
  vi.doMock("./lib/socket.js", () => socket);
  const closeDb = vi.fn(record("closeDb"));
  vi.doMock("./db/db.js", () => ({ closeDb }));

  const s3 = {
    startS3DeletionWorker: vi.fn(),
    stopS3DeletionWorker: vi.fn(() => {
      calls.push("stop s3 worker");
      return Promise.resolve(true);
    }),
  };
  vi.doMock("./modules/documents/s3_deletion_worker.scheduler.js", () => s3);
  const cleanup = {
    startPendingUploadCleanup: vi.fn(),
    stopPendingUploadCleanup: vi.fn(() => {
      calls.push("stop cleanup worker");
      return Promise.resolve(true);
    }),
  };
  vi.doMock(
    "./modules/documents/pending_upload_cleanup.scheduler.js",
    () => cleanup,
  );
  const ledger = {
    resolveLedgerPath: vi.fn(resolveLedgerPath),
    ensureLedger: vi.fn(() => {
      calls.push("ensure ledger");
      return Promise.resolve();
    }),
  };
  vi.doMock("./lib/erasure-ledger.js", () => ledger);
  const ledgerPrune = {
    startErasureLedgerPrune: vi.fn(),
    stopErasureLedgerPrune: vi.fn(() => Promise.resolve(true)),
  };
  vi.doMock("./lib/erasure-ledger.scheduler.js", () => ledgerPrune);

  const retention = {
    startRetentionWorker: vi.fn(),
    stopRetentionWorker: vi.fn(() => Promise.resolve(true)),
  };
  vi.doMock("./modules/retention/retention.scheduler.js", () => retention);

  const handlers = new Map<string, Signal>();
  const onSpy = vi.spyOn(process, "on").mockImplementation(((
    event: string,
    handler: Signal,
  ) => {
    handlers.set(event, handler);
    return process;
  }) as typeof process.on);
  const exit = vi.spyOn(process, "exit").mockImplementation(((
    code?: number,
  ) => {
    calls.push(`exit:${code}`);
  }) as typeof process.exit);

  try {
    await import("./server.js");
  } finally {
    onSpy.mockRestore();
  }

  return {
    calls,
    log,
    exit,
    socket,
    s3,
    cleanup,
    ledger,
    ledgerPrune,
    retention,
    httpServer,
    signal: (name: NodeJS.Signals) => handlers.get(name)!(name),
    listening: () => onListening?.(),
    hasHandler: (event: string) => handlers.has(event),
  };
};

describe("server", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const path of [
      "node:http",
      "./app.js",
      "./config/env.js",
      "./config/config.js",
      "./lib/logger.js",
      "./lib/email/mailer.js",
      "./lib/socket.js",
      "./db/db.js",
      "./modules/documents/s3_deletion_worker.scheduler.js",
      "./modules/documents/pending_upload_cleanup.scheduler.js",
      "./lib/erasure-ledger.js",
      "./lib/erasure-ledger.scheduler.js",
      "./modules/retention/retention.scheduler.js",
    ]) {
      vi.doUnmock(path);
    }
  });

  it("starts the workers once listening and shuts down in order on SIGTERM", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = await loadServer();
    await flush();
    ctx.listening();

    expect(ctx.s3.startS3DeletionWorker).toHaveBeenCalledWith({
      intervalMs: 60_000,
    });
    expect(ctx.cleanup.startPendingUploadCleanup).toHaveBeenCalledWith({
      intervalMs: 900_000,
    });
    expect(ctx.retention.startRetentionWorker).toHaveBeenCalledWith({
      intervalMs: 86_400_000,
    });

    ctx.signal("SIGTERM");
    await flush();
    await flush();

    expect(ctx.calls).toEqual([
      "listen",
      "server.close",
      "stop s3 worker",
      "stop cleanup worker",
      "io.close",
      "redis.close",
      "closeDb",
      "exit:0",
    ]);
    expect(ctx.s3.stopS3DeletionWorker).toHaveBeenCalledWith({
      timeoutMs: 10_000,
    });
    expect(ctx.retention.stopRetentionWorker).toHaveBeenCalledWith({
      timeoutMs: 10_000,
    });
  });

  it("without a ledger path (dev/test) starts no ledger prune", async () => {
    const ctx = await loadServer();
    await flush();
    ctx.listening();

    expect(ctx.ledger.ensureLedger).not.toHaveBeenCalled();
    expect(ctx.ledgerPrune.startErasureLedgerPrune).not.toHaveBeenCalled();
  });

  it("creates the ledger before startup, prunes it daily and stops the prune on shutdown", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = await loadServer({
      resolveLedgerPath: () => "/home/cmp_test/state/erasure-ledger.jsonl",
    });
    await flush();
    ctx.listening();

    expect(ctx.ledger.ensureLedger).toHaveBeenCalledWith(
      "/home/cmp_test/state/erasure-ledger.jsonl",
    );
    expect(ctx.calls.slice(0, 2)).toEqual(["ensure ledger", "listen"]);
    expect(ctx.ledgerPrune.startErasureLedgerPrune).toHaveBeenCalledWith({
      path: "/home/cmp_test/state/erasure-ledger.jsonl",
    });

    ctx.signal("SIGTERM");
    await flush();
    await flush();
    expect(ctx.ledgerPrune.stopErasureLedgerPrune).toHaveBeenCalledWith({
      timeoutMs: 10_000,
    });
    expect(ctx.calls.at(-1)).toBe("exit:0");
  });

  it("refuses to start in production without ERASURE_LEDGER_PATH", async () => {
    const ctx = await loadServer({
      resolveLedgerPath: () => {
        throw new Error(
          "ERASURE_LEDGER_PATH is required when NODE_ENV=production",
        );
      },
    });
    await flush();
    await flush();

    expect(ctx.httpServer.listen).not.toHaveBeenCalled();
    expect(ctx.socket.initSocket).not.toHaveBeenCalled();
    expect(ctx.log.fatal).toHaveBeenCalledWith(
      expect.anything(),
      "startup failed",
    );
    expect(ctx.calls).toContain("exit:1");
  });

  it("handles SIGINT the same way", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = await loadServer();
    await flush();
    ctx.listening();

    ctx.signal("SIGINT");
    await flush();
    await flush();
    expect(ctx.calls.at(-1)).toBe("exit:0");
  });

  it("exits 0 on a SIGTERM that arrives before listen, and never listens", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Redis is still connecting when the signal arrives.
    let finishInit!: () => void;
    const ctx = await loadServer({
      initSocket: () => new Promise<void>((resolve) => (finishInit = resolve)),
    });
    expect(ctx.hasHandler("SIGTERM")).toBe(true);

    ctx.signal("SIGTERM");
    await flush();
    await flush();

    expect(ctx.calls).toEqual([
      "server.close",
      "stop s3 worker",
      "stop cleanup worker",
      "io.close",
      "redis.close",
      "closeDb",
      "exit:0",
    ]);
    expect(ctx.log.error).not.toHaveBeenCalled();

    // initSocket finishing late must not open the port or start workers.
    finishInit();
    await flush();
    expect(ctx.httpServer.listen).not.toHaveBeenCalled();
    expect(ctx.s3.startS3DeletionWorker).not.toHaveBeenCalled();
  });

  it("does not report a startup failure caused by the shutdown itself", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let failInit!: (err: Error) => void;
    const ctx = await loadServer({
      initSocket: () =>
        new Promise<void>((_resolve, reject) => (failInit = reject)),
    });

    ctx.signal("SIGTERM");
    await flush();
    // Destroying the connecting Redis clients rejects initSocket.
    failInit(new Error("The client is closed"));
    await flush();

    expect(ctx.log.fatal).not.toHaveBeenCalled();
    expect(ctx.exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("does not start workers when listen completes after a SIGTERM", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = await loadServer();
    await flush();
    expect(ctx.httpServer.listen).toHaveBeenCalled();

    ctx.signal("SIGTERM");
    ctx.listening();
    await flush();

    expect(ctx.s3.startS3DeletionWorker).not.toHaveBeenCalled();
    expect(ctx.cleanup.startPendingUploadCleanup).not.toHaveBeenCalled();
  });

  it("exits 1 when startup fails", async () => {
    const err = new Error("ECONNREFUSED");
    const ctx = await loadServer({ initSocket: () => Promise.reject(err) });
    await flush();

    expect(ctx.log.fatal).toHaveBeenCalledWith({ err }, "startup failed");
    expect(ctx.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(ctx.httpServer.listen).not.toHaveBeenCalled();
  });
});
