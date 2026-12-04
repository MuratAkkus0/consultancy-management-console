// initSocket wiring: socket.io, the Redis adapter and the conversations
// handlers are all mocked, so no port, Redis or real socket is used.
import { beforeEach, describe, expect, it, vi } from "vitest";

const loadSocket = async () => {
  vi.resetModules();

  type Handler = (...args: unknown[]) => unknown;
  const io = {
    adapter: vi.fn(),
    use: vi.fn(),
    on: vi.fn(),
    close: vi.fn(() => Promise.resolve()),
  };
  const Server = vi.fn(function () {
    return io;
  });

  const makeRedis = () => ({
    on: vi.fn(),
    connect: vi.fn(() => Promise.resolve()),
    isOpen: true,
    isReady: true,
    close: vi.fn(() => Promise.resolve()),
    destroy: vi.fn(),
  });
  const pub = { ...makeRedis(), duplicate: vi.fn() };
  const sub = makeRedis();
  pub.duplicate.mockReturnValue(sub);
  const createClient = vi.fn(() => pub);

  const adapter = { name: "redis-adapter" };
  const createAdapter = vi.fn(() => adapter);
  const socketRequireAuth = vi.fn(() => Promise.resolve());
  const registerConversationsSocket = vi.fn();
  const log = { error: vi.fn(), warn: vi.fn() };

  vi.doMock("socket.io", () => ({ Server }));
  vi.doMock("redis", () => ({ createClient }));
  vi.doMock("@socket.io/redis-adapter", () => ({ createAdapter }));
  vi.doMock("../config/env.js", () => ({
    env: {
      ALLOWED_ORIGINS: ["https://app.example.test"],
      AWS_REDIS_URL: "redis://redis.example.test:6379",
    },
  }));
  vi.doMock("../middleware/socket-auth.middleware.js", () => ({
    socketRequireAuth,
  }));
  vi.doMock("../modules/conversations/conversations.socket.js", () => ({
    registerConversationsSocket,
  }));
  vi.doMock("./logger.js", () => ({ logger: { child: () => log } }));

  const mod = await import("./socket.js");
  const handlerOf = (mock: { mock: { calls: unknown[][] } }, event: string) =>
    mock.mock.calls.find(([e]) => e === event)?.[1] as Handler;

  return {
    mod,
    io,
    Server,
    pub,
    sub,
    createClient,
    createAdapter,
    adapter,
    socketRequireAuth,
    registerConversationsSocket,
    log,
    handlerOf,
  };
};

let ctx: Awaited<ReturnType<typeof loadSocket>>;

beforeEach(async () => {
  ctx = await loadSocket();
});

describe("getIo", () => {
  it("throws before initSocket has run", () => {
    expect(() => ctx.mod.getIo()).toThrow("Socket is undefined.");
  });

  it("returns the server once initialised", async () => {
    const server = await ctx.mod.initSocket({} as never);
    expect(ctx.mod.getIo()).toBe(server);
    expect(server).toBe(ctx.io);
  });
});

describe("initSocket", () => {
  it("restricts CORS to the allowed origins with credentials", async () => {
    const http = { fake: "http-server" };
    await ctx.mod.initSocket(http as never);

    expect(ctx.Server).toHaveBeenCalledWith(http, {
      cors: { origin: ["https://app.example.test"], credentials: true },
    });
  });

  it("connects pub/sub Redis clients and installs the Redis adapter", async () => {
    await ctx.mod.initSocket({} as never);

    expect(ctx.createClient).toHaveBeenCalledWith({
      url: "redis://redis.example.test:6379",
    });
    expect(ctx.pub.connect).toHaveBeenCalledOnce();
    expect(ctx.sub.connect).toHaveBeenCalledOnce();
    expect(ctx.createAdapter).toHaveBeenCalledWith(ctx.pub, ctx.sub);
    expect(ctx.io.adapter).toHaveBeenCalledWith(ctx.adapter);
  });

  it("logs Redis client errors with the client name", async () => {
    await ctx.mod.initSocket({} as never);
    const err = new Error("ECONNRESET");

    ctx.handlerOf(ctx.pub.on, "error")(err);
    ctx.handlerOf(ctx.sub.on, "error")(err);

    expect(ctx.log.error).toHaveBeenCalledWith(
      { err, client: "pub" },
      "redis client error",
    );
    expect(ctx.log.error).toHaveBeenCalledWith(
      { err, client: "sub" },
      "redis client error",
    );
  });

  it("fails when Redis cannot connect and does not install the adapter", async () => {
    ctx.sub.connect.mockRejectedValueOnce(new Error("refused"));

    await expect(ctx.mod.initSocket({} as never)).rejects.toThrow("refused");
    expect(ctx.io.adapter).not.toHaveBeenCalled();
    expect(ctx.io.use).not.toHaveBeenCalled();
  });

  it("runs every handshake through socketRequireAuth", async () => {
    await ctx.mod.initSocket({} as never);
    const [[middleware]] = ctx.io.use.mock.calls as unknown as [
      [(s: unknown, n: unknown) => void],
    ];
    const socket = { id: "s1" };
    const next = vi.fn();

    middleware(socket, next);

    expect(ctx.socketRequireAuth).toHaveBeenCalledWith(socket, next);
  });

  it("joins the user's private room and registers conversation handlers on connect", async () => {
    await ctx.mod.initSocket({} as never);
    const onConnection = ctx.handlerOf(ctx.io.on, "connection");
    const socket = {
      data: { user: { id: "u-42" } },
      join: vi.fn(() => Promise.resolve()),
    };

    await onConnection(socket);

    expect(socket.join).toHaveBeenCalledWith("user:u-42");
    expect(ctx.registerConversationsSocket).toHaveBeenCalledWith(socket);
  });
});

describe("closeSocket", () => {
  it("does nothing before initSocket has run", async () => {
    await expect(ctx.mod.closeSocket()).resolves.toBeUndefined();
    expect(ctx.io.close).not.toHaveBeenCalled();
  });

  it("closes the socket.io server", async () => {
    await ctx.mod.initSocket({} as never);
    await ctx.mod.closeSocket();
    expect(ctx.io.close).toHaveBeenCalledOnce();
  });
});

describe("closeRedisClients", () => {
  it("does nothing before initSocket has run", async () => {
    await expect(ctx.mod.closeRedisClients()).resolves.toBeUndefined();
    expect(ctx.pub.close).not.toHaveBeenCalled();
  });

  it("closes both ready clients gracefully", async () => {
    await ctx.mod.initSocket({} as never);
    await ctx.mod.closeRedisClients();

    expect(ctx.pub.close).toHaveBeenCalledOnce();
    expect(ctx.sub.close).toHaveBeenCalledOnce();
    expect(ctx.pub.destroy).not.toHaveBeenCalled();

    // A second call (e.g. a repeated shutdown step) is a no-op.
    await ctx.mod.closeRedisClients();
    expect(ctx.pub.close).toHaveBeenCalledOnce();
  });

  it("destroys a client that is still connecting", async () => {
    // Startup still waiting for Redis when the SIGTERM arrives.
    ctx.pub.connect.mockReturnValueOnce(new Promise<void>(() => undefined));
    ctx.pub.isReady = false;
    void ctx.mod.initSocket({} as never);
    await Promise.resolve();

    await ctx.mod.closeRedisClients();

    expect(ctx.pub.destroy).toHaveBeenCalledOnce();
    expect(ctx.pub.close).not.toHaveBeenCalled();
    expect(ctx.sub.close).toHaveBeenCalledOnce();
  });

  it("skips a client that is not open", async () => {
    await ctx.mod.initSocket({} as never);
    ctx.sub.isOpen = false;

    await ctx.mod.closeRedisClients();

    expect(ctx.sub.close).not.toHaveBeenCalled();
    expect(ctx.sub.destroy).not.toHaveBeenCalled();
    expect(ctx.pub.close).toHaveBeenCalledOnce();
  });

  it("destroys a client whose graceful close fails", async () => {
    await ctx.mod.initSocket({} as never);
    const err = new Error("socket closed unexpectedly");
    ctx.pub.close.mockRejectedValueOnce(err);

    await ctx.mod.closeRedisClients();

    expect(ctx.pub.destroy).toHaveBeenCalledOnce();
    expect(ctx.log.warn).toHaveBeenCalledWith(
      { err },
      "redis client close failed; destroying it",
    );
  });
});
