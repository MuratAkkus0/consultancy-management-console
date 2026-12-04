import { Server } from "socket.io";
import { env } from "../config/env.js";
import { socketRequireAuth } from "../middleware/socket-auth.middleware.js";
import type { Server as HttpServer } from "node:http";
import type {
  AppSocketServer,
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
  SocketData,
} from "../types/socket.js";
import { registerConversationsSocket } from "../modules/conversations/conversations.socket.js";
import { createClient } from "redis";
import { createAdapter } from "@socket.io/redis-adapter";
import { logger } from "./logger.js";

const log = logger.child({ module: "socket" });

let io: AppSocketServer | undefined;

let redisPubClient: ReturnType<typeof createClient> | undefined;
let redisSubClient: ReturnType<typeof createClient> | undefined;

export const initSocket = async (server: HttpServer) => {
  io = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    InterServerEvents,
    SocketData
  >(server, {
    cors: {
      origin: env.ALLOWED_ORIGINS,
      credentials: true,
    },
  });

  redisPubClient = createClient({
    url: env.AWS_REDIS_URL,
  });

  redisSubClient = redisPubClient.duplicate();

  redisPubClient.on("error", (err) => {
    log.error({ err, client: "pub" }, "redis client error");
  });

  redisSubClient.on("error", (err) => {
    log.error({ err, client: "sub" }, "redis client error");
  });

  await Promise.all([redisPubClient.connect(), redisSubClient.connect()]);

  io.adapter(createAdapter(redisPubClient, redisSubClient));

  io.use((socket, next) => {
    void socketRequireAuth(socket, next);
  });

  io.on("connection", async (socket) => {
    await socket.join(`user:${socket.data.user.id}`);
    registerConversationsSocket(socket);
  });

  return io;
};

export const getIo = () => {
  if (!io) {
    throw new Error("Socket is undefined.");
  }

  return io;
};

// Shutdown step: disconnects every socket client and closes the adapter. It
// also calls close() on the HTTP server, which is a no-op when the caller has
// already stopped it (socket.io ignores the "not running" error).
export const closeSocket = async () => {
  if (!io) {
    return;
  }
  await io.close();
};

// Shutdown step, after closeSocket: closes the Redis pub/sub clients of the
// socket.io adapter. A ready client is closed gracefully (close() is the
// redis v5+ replacement of quit()); one that is still connecting, e.g. on a
// SIGTERM during startup, is destroyed so its reconnect loop stops.
export const closeRedisClients = async () => {
  await Promise.all(
    [redisPubClient, redisSubClient].map(async (client) => {
      if (!client?.isOpen) {
        return;
      }
      if (!client.isReady) {
        client.destroy();
        return;
      }
      try {
        await client.close();
      } catch (err) {
        log.warn({ err }, "redis client close failed; destroying it");
        client.destroy();
      }
    }),
  );
  redisPubClient = undefined;
  redisSubClient = undefined;
};
