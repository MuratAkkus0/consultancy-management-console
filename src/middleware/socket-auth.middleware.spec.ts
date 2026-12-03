// socketRequireAuth: the socket.io handshake equivalent of requireAuth. It
// never throws; every outcome goes through next(err?).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSocket } from "../types/socket.js";

const getSession = vi.fn();
vi.mock("../lib/auth.js", () => ({ auth: { api: { getSession } } }));

const { socketRequireAuth } = await import("./socket-auth.middleware.js");

const makeSocket = (headers: Record<string, string> = {}) =>
  ({ handshake: { headers }, data: {} }) as unknown as AppSocket;

const user = { id: "u-1", role: "student", status: "active" };

beforeEach(() => {
  getSession.mockReset();
});

describe("socketRequireAuth", () => {
  it("reads the session from the handshake headers", async () => {
    getSession.mockResolvedValue({ user, session: {} });

    await socketRequireAuth(makeSocket({ cookie: "sid=1" }), vi.fn());

    const [{ headers }] = getSession.mock.calls[0] as [{ headers: Headers }];
    expect(headers.get("cookie")).toBe("sid=1");
  });

  it("stores the user on socket.data and calls next without an error", async () => {
    getSession.mockResolvedValue({ user, session: {} });
    const socket = makeSocket();
    const next = vi.fn();

    await socketRequireAuth(socket, next);

    expect(socket.data.user).toBe(user);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });

  it("rejects the handshake when there is no session", async () => {
    getSession.mockResolvedValue(null);
    const socket = makeSocket();
    const next = vi.fn();

    await socketRequireAuth(socket, next);

    expect(next).toHaveBeenCalledOnce();
    expect(next.mock.calls[0]![0]).toEqual(new Error("Unauthorized."));
    expect(socket.data.user).toBeUndefined();
  });

  it("rejects an inactive account", async () => {
    getSession.mockResolvedValue({
      user: { ...user, status: "inactive" },
      session: {},
    });
    const socket = makeSocket();
    const next = vi.fn();

    await socketRequireAuth(socket, next);

    expect(next.mock.calls[0]![0]).toEqual(new Error("Account is not active."));
    expect(socket.data.user).toBeUndefined();
  });

  it("forwards an Error thrown by getSession", async () => {
    const boom = new Error("db down");
    getSession.mockRejectedValue(boom);
    const next = vi.fn();

    await socketRequireAuth(makeSocket(), next);

    expect(next).toHaveBeenCalledWith(boom);
  });

  it("wraps a non-Error rejection in a generic Error", async () => {
    getSession.mockRejectedValue("nope");
    const socket = makeSocket();
    const next = vi.fn();

    await socketRequireAuth(socket, next);

    expect(next.mock.calls[0]![0]).toEqual(new Error("Authentication failed."));
    expect(socket.data.user).toBeUndefined();
  });
});
