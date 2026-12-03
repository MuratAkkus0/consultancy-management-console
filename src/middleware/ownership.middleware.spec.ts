// requireSelfOrAdmin: a user may act on their own :id; only an admin may act
// on someone else's.
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { requireSelfOrAdmin } from "./ownership.middleware.js";

const res = {} as Response;
const reqFor = (id: string, user?: { id: string; role: string }) =>
  ({ params: { id }, user }) as unknown as Request;

describe("requireSelfOrAdmin", () => {
  it("allows a user acting on their own id", () => {
    const next = vi.fn();
    requireSelfOrAdmin(
      reqFor("u-1", { id: "u-1", role: "student" }),
      res,
      next,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it("allows an admin acting on another user's id", () => {
    const next = vi.fn();
    requireSelfOrAdmin(reqFor("u-2", { id: "a-1", role: "admin" }), res, next);
    expect(next).toHaveBeenCalledOnce();
  });

  it.each(["student", "consultant"])(
    "throws 403 for a %s acting on another user's id",
    (role) => {
      const next = vi.fn();
      expect(() =>
        requireSelfOrAdmin(reqFor("u-2", { id: "u-1", role }), res, next),
      ).toThrow(expect.objectContaining({ status: 403 }));
      expect(next).not.toHaveBeenCalled();
    },
  );

  it("throws 403 without a user on a route with an :id", () => {
    const next = vi.fn();
    expect(() => requireSelfOrAdmin(reqFor("u-2"), res, next)).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  // Regression (fixed in this PR): with no user and no :id param,
  // `undefined === undefined` used to count as "self" and called next().
  it("denies a missing user even when :id is missing too", () => {
    const next = vi.fn();
    const req = { params: {}, user: undefined } as unknown as Request;
    expect(() => requireSelfOrAdmin(req, res, next)).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    expect(next).not.toHaveBeenCalled();
  });
});
