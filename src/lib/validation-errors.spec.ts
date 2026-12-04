// The 400 body every validate* middleware produces: a readable summary, one
// human message per field, and the raw zod issues, end to end through the
// real error handler.
import express from "express";
import createHttpError from "http-errors";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { errorHandler } from "../middleware/error-handler.middleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../middleware/validate.middleware.js";
import { summarizeFieldErrors } from "./validation-errors.js";

const courseSchema = z.object({
  consultantId: z.uuid().optional(),
  courseName: z.string().trim().min(1).max(10),
  email: z.email().optional(),
  website: z.url().optional(),
  startDate: z.iso.date().optional(),
  seats: z.number().int().min(1).optional(),
  level: z.enum(["A1", "A2"]).optional(),
  password: z.string().min(8).optional(),
  tags: z.array(z.string()).min(1).optional(),
  nested: z.object({ city: z.string() }).optional(),
});

const app = express();
app.use(express.json());
app.post("/courses", validateBody(courseSchema), (_req, res) => {
  res.json({ ok: true });
});
app.get(
  "/courses",
  validateQuery(z.object({ page: z.coerce.number().int().positive() })),
  (_req, res) => {
    res.json({ ok: true });
  },
);
app.get(
  "/courses/:id",
  validateParams(z.object({ id: z.uuid() })),
  (_req, res) => {
    res.json({ ok: true });
  },
);
app.post(
  "/refined",
  validateBody(
    z
      .object({ a: z.string() })
      .partial()
      .refine((d) => Object.keys(d).length > 0, {
        message: "At least one field must be provided.",
      }),
  ),
  (_req, res) => {
    res.json({ ok: true });
  },
);
app.use(errorHandler);

const messageFor = (body: unknown, field: string) =>
  (body as { errors: { field: string; message: string }[] }).errors.find(
    (e) => e.field === field,
  )?.message;

describe("validation error body", () => {
  it("returns 400 with a per-field message for every missing or invalid field", async () => {
    const res = await request(app).post("/courses").send({
      consultantId: "",
      email: "not-an-email",
      website: "nope",
      startDate: "04.12.2026",
      seats: 0,
      level: "C9",
      password: "short",
      tags: [],
      nested: {},
    });

    expect(res.status).toBe(400);
    expect(res.body.error).not.toBe("Validation failed");
    expect(res.body.message).toBe(res.body.error);
    expect(res.body.issues).toBeInstanceOf(Array);
    // The submitted values are never echoed back.
    expect(JSON.stringify(res.body)).not.toContain("not-an-email");
    for (const e of res.body.errors) {
      expect(e).toMatchObject({
        field: expect.any(String),
        code: expect.any(String),
        rule: expect.any(String),
        message: expect.any(String),
      });
      expect(e).not.toHaveProperty("input");
    }

    expect(messageFor(res.body, "courseName")).toBe("This field is required.");
    expect(messageFor(res.body, "consultantId")).toBe(
      "This field is required.",
    );
    expect(messageFor(res.body, "email")).toBe("Enter a valid email address.");
    expect(messageFor(res.body, "website")).toMatch(/valid URL/);
    expect(messageFor(res.body, "startDate")).toBe(
      "Enter a valid date (YYYY-MM-DD).",
    );
    expect(messageFor(res.body, "seats")).toBe("Must be at least 1.");
    expect(messageFor(res.body, "level")).toBe("Must be one of: A1, A2.");
    expect(messageFor(res.body, "password")).toBe(
      "Must be at least 8 characters.",
    );
    expect(messageFor(res.body, "tags")).toBe("Select at least 1 item.");
    expect(messageFor(res.body, "nested.city")).toBe("This field is required.");
  });

  it("treats a blank required string as missing and reports a too-long one", async () => {
    const blank = await request(app)
      .post("/courses")
      .send({ courseName: "   " });
    expect(blank.body.errors).toEqual([
      {
        field: "courseName",
        code: "too_small",
        rule: "required",
        message: "This field is required.",
      },
    ]);
    expect(blank.body.error).toBe("courseName: This field is required.");

    const long = await request(app)
      .post("/courses")
      .send({ courseName: "x".repeat(11) });
    expect(messageFor(long.body, "courseName")).toBe(
      "Must be at most 10 characters.",
    );
    expect(long.body.errors[0]).toMatchObject({
      rule: "too_long",
      params: { max: 10 },
    });
  });

  it("reports a wrong type plainly", async () => {
    const res = await request(app)
      .post("/courses")
      .send({ courseName: "ok", seats: "three" });
    expect(messageFor(res.body, "seats")).toBe("Must be a number.");
    expect(
      (res.body as { errors: { field: string; rule: string }[] }).errors.find(
        (e) => e.field === "seats",
      )?.rule,
    ).toBe("invalid_number");
  });

  it("keeps a message written on the schema and uses an empty field for object-level errors", async () => {
    const res = await request(app).post("/refined").send({});
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([
      {
        field: "",
        code: "custom",
        rule: "custom",
        message: "At least one field must be provided.",
      },
    ]);
    expect(res.body.error).toBe("At least one field must be provided.");
  });

  it("uses the same shape for query and params", async () => {
    const q = await request(app).get("/courses?page=-1");
    expect(q.status).toBe(400);
    expect(q.body.errors).toEqual([
      {
        field: "page",
        code: "too_small",
        rule: "too_small",
        params: { min: 0, inclusive: false },
        message: "Must be greater than 0.",
      },
    ]);

    const p = await request(app).get("/courses/abc");
    expect(p.status).toBe(400);
    expect(p.body.errors).toEqual([
      {
        field: "id",
        code: "invalid_format",
        rule: "invalid_option",
        message: "Select a valid option.",
      },
    ]);
  });

  it("leaves other http errors without errors/message", async () => {
    const other = express();
    other.get("/x", () => {
      throw createHttpError(404, "Nope");
    });
    other.use(errorHandler);
    const res = await request(other).get("/x");
    expect(res.body).toEqual({ error: "Nope" });
  });
});

describe("summarizeFieldErrors", () => {
  it("lists several fields and caps the list", () => {
    const errors = Array.from({ length: 7 }, (_, i) => ({
      field: `f${i}`,
      code: "too_small",
      message: "This field is required.",
    }));
    const summary = summarizeFieldErrors(errors);
    expect(summary).toMatch(/^Please correct the following fields: f0: /);
    expect(summary).toContain("(+2 more)");
    expect(summary).not.toContain("f5");
  });

  it("never returns an empty string", () => {
    expect(summarizeFieldErrors([])).toBe("The request is invalid.");
  });
});
