// validate*: reject invalid input with 400 + per-field errors + zod issues, and replace the
// request part with the parsed (coerced, stripped, defaulted) data.
import type { Request, Response } from "express";
import createHttpError from "http-errors";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  validateBody,
  validateBodyByRole,
  validateParams,
  validateQuery,
} from "./validate.middleware.js";

const res = {} as Response;

const catchError = (fn: () => void) => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected the middleware to throw");
};

const expectValidationError = (err: unknown, path: string) => {
  expect(createHttpError.isHttpError(err)).toBe(true);
  const httpErr = err as createHttpError.HttpError & {
    issues: { path: unknown[] }[];
    errors: { field: string; message: string }[];
  };
  expect(httpErr.status).toBe(400);
  expect(httpErr.message).not.toBe("Validation failed");
  expect(httpErr.message).toContain(path);
  expect(httpErr.issues.map((i) => i.path.join("."))).toContain(path);
  expect(httpErr.errors.map((e) => e.field)).toContain(path);
};

describe("validateBody", () => {
  const schema = z.object({
    name: z.string().min(1),
    age: z.coerce.number().int(),
    tags: z.array(z.string()).default([]),
  });

  it("replaces req.body with the parsed data and calls next", () => {
    const req = {
      body: { name: "Ada", age: "36", extra: "dropped" },
    } as unknown as Request;
    const next = vi.fn();

    validateBody(schema)(req, res, next);

    expect(req.body).toEqual({ name: "Ada", age: 36, tags: [] });
    expect(next).toHaveBeenCalledOnce();
  });

  it("throws 400 with the zod issues and leaves req.body untouched", () => {
    const body = { name: "", age: "x" };
    const req = { body } as unknown as Request;
    const next = vi.fn();

    const err = catchError(() => validateBody(schema)(req, res, next));

    expectValidationError(err, "name");
    expectValidationError(err, "age");
    expect(req.body).toBe(body);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("validateBodyByRole", () => {
  const studentSchema = z.object({ bio: z.string() });
  const adminSchema = z.object({ bio: z.string(), status: z.string() });
  const mw = validateBodyByRole({ student: studentSchema, admin: adminSchema });

  const reqAs = (role: string, body: unknown) =>
    ({ user: { id: "u", role }, body }) as unknown as Request;

  it("validates with the schema of the caller's role", () => {
    const next = vi.fn();
    const req = reqAs("student", { bio: "hi", status: "active" });

    mw(req, res, next);

    // The student schema does not know `status`, so it is stripped.
    expect(req.body).toEqual({ bio: "hi" });
    expect(next).toHaveBeenCalledOnce();
  });

  it("uses a different schema for another role", () => {
    const next = vi.fn();
    const req = reqAs("admin", { bio: "hi", status: "active" });

    mw(req, res, next);

    expect(req.body).toEqual({ bio: "hi", status: "active" });
  });

  it("throws 400 when the role's schema rejects the body", () => {
    const next = vi.fn();
    const err = catchError(() => mw(reqAs("admin", { bio: "hi" }), res, next));
    expectValidationError(err, "status");
    expect(next).not.toHaveBeenCalled();
  });

  it.each(["consultant", "superuser", ""])(
    "throws 403 for role %j without a schema",
    (role) => {
      const next = vi.fn();
      expect(() => mw(reqAs(role, { bio: "hi" }), res, next)).toThrow(
        expect.objectContaining({ status: 403 }),
      );
      expect(next).not.toHaveBeenCalled();
    },
  );
});

describe("validateQuery", () => {
  const schema = z.object({
    page: z.coerce.number().int().positive().default(1),
    q: z.string().optional(),
  });

  // Express 5 defines req.query as a getter on the prototype.
  const makeReq = (query: Record<string, string>) => {
    const proto = {};
    Object.defineProperty(proto, "query", { get: () => query });
    return Object.create(proto) as Request;
  };

  it("redefines the getter-only req.query with parsed data", () => {
    const req = makeReq({ page: "3", junk: "x" });
    const next = vi.fn();

    validateQuery(schema)(req, res, next);

    expect(req.query).toEqual({ page: 3 });
    expect(next).toHaveBeenCalledOnce();
  });

  it("applies defaults", () => {
    const req = makeReq({});
    validateQuery(schema)(req, res, vi.fn());
    expect(req.query).toEqual({ page: 1 });
  });

  it("throws 400 on an invalid query", () => {
    const next = vi.fn();
    const err = catchError(() =>
      validateQuery(schema)(makeReq({ page: "-1" }), res, next),
    );
    expectValidationError(err, "page");
    expect(next).not.toHaveBeenCalled();
  });
});

describe("validateParams", () => {
  const schema = z.object({ id: z.uuid() });
  const id = "00000000-0000-4000-8000-000000000001";

  it("replaces req.params with parsed data", () => {
    const req = { params: { id, other: "x" } } as unknown as Request;
    const next = vi.fn();

    validateParams(schema)(req, res, next);

    expect(req.params).toEqual({ id });
    expect(next).toHaveBeenCalledOnce();
  });

  it("throws 400 on a non-uuid id", () => {
    const next = vi.fn();
    const err = catchError(() =>
      validateParams(schema)(
        { params: { id: "nope" } } as unknown as Request,
        res,
        next,
      ),
    );
    expectValidationError(err, "id");
    expect(next).not.toHaveBeenCalled();
  });
});
