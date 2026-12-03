// requireRole: only the listed roles pass; an unknown role string is rejected
// even if it happens to be listed by a caller.
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { requireRole } from "./role.middleware.js";

const res = {} as Response;
const reqAs = (user?: { id: string; role: string }) =>
  ({ user }) as unknown as Request;

describe("requireRole", () => {
  it("throws 401 when no user is on the request", () => {
    const next = vi.fn();
    expect(() => requireRole("admin")(reqAs(), res, next)).toThrow(
      expect.objectContaining({ status: 401 }),
    );
    expect(next).not.toHaveBeenCalled();
  });

  it("calls next for an allowed role", () => {
    const next = vi.fn();
    requireRole("consultant", "admin")(
      reqAs({ id: "u", role: "admin" }),
      res,
      next,
    );
    expect(next).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledWith();
  });

  it.each([
    ["student", ["admin"]],
    ["consultant", ["student", "admin"]],
    ["admin", ["student"]],
  ] as const)("throws 403 for %s when only %j are allowed", (role, allowed) => {
    const next = vi.fn();
    expect(() =>
      requireRole(...allowed)(reqAs({ id: "u", role }), res, next),
    ).toThrow(expect.objectContaining({ status: 403, message: "Forbidden" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("throws 403 for a role outside the enum", () => {
    const next = vi.fn();
    expect(() =>
      requireRole("admin", "consultant", "student")(
        reqAs({ id: "u", role: "superuser" }),
        res,
        next,
      ),
    ).toThrow(expect.objectContaining({ status: 403 }));
    expect(next).not.toHaveBeenCalled();
  });

  it("throws 403 when no roles are allowed at all", () => {
    const next = vi.fn();
    expect(() =>
      requireRole()(reqAs({ id: "u", role: "admin" }), res, next),
    ).toThrow(expect.objectContaining({ status: 403 }));
  });
});
