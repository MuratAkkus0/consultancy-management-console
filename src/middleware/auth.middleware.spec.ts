// requireAuth: resolves the Better Auth session from the request headers and
// only lets active accounts through. lib/auth.ts is mocked, so no DB is used.
import type { NextFunction, Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getSession = vi.fn();
vi.mock("../lib/auth.js", () => ({ auth: { api: { getSession } } }));

const { requireAuth } = await import("./auth.middleware.js");

const makeReq = (headers: Record<string, string> = {}) =>
  ({ headers }) as unknown as Request;
const res = {} as Response;

const user = { id: "u-1", role: "student", status: "active" };
const session = { id: "s-1", userId: "u-1", token: "t" };

beforeEach(() => {
  getSession.mockReset();
});

describe("requireAuth", () => {
  it("passes the request headers to getSession", async () => {
    getSession.mockResolvedValue({ user, session });
    const next = vi.fn();

    await requireAuth(
      makeReq({ cookie: "better-auth.session_token=abc" }),
      res,
      next as NextFunction,
    );

    const [{ headers }] = getSession.mock.calls[0] as [{ headers: Headers }];
    expect(headers).toBeInstanceOf(Headers);
    expect(headers.get("cookie")).toBe("better-auth.session_token=abc");
  });

  it("throws 401 when there is no session", async () => {
    getSession.mockResolvedValue(null);
    const next = vi.fn();
    const req = makeReq();

    await expect(requireAuth(req, res, next)).rejects.toMatchObject({
      status: 401,
      message: "Unauthorized.",
    });
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });

  it.each(["inactive", "deleted", "soft_deleted", "pending"])(
    "throws 403 for a %s account",
    async (status) => {
      getSession.mockResolvedValue({ user: { ...user, status }, session });
      const next = vi.fn();
      const req = makeReq();

      await expect(requireAuth(req, res, next)).rejects.toMatchObject({
        status: 403,
        message: "Account is not active.",
      });
      expect(next).not.toHaveBeenCalled();
      expect(req.user).toBeUndefined();
      expect(req.session).toBeUndefined();
    },
  );

  it("sets req.user and req.session and calls next for an active account", async () => {
    getSession.mockResolvedValue({ user, session });
    const next = vi.fn();
    const req = makeReq();

    await requireAuth(req, res, next);

    expect(req.user).toBe(user);
    expect(req.session).toBe(session);
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });

  it("propagates a getSession failure instead of authenticating", async () => {
    getSession.mockRejectedValue(new Error("db down"));
    const next = vi.fn();
    const req = makeReq();

    await expect(requireAuth(req, res, next)).rejects.toThrow("db down");
    expect(next).not.toHaveBeenCalled();
    expect(req.user).toBeUndefined();
  });
});
