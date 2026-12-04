// AKK-142: list filters can be a person's email or name; the request log line
// must not carry them. The app logger is swapped for one that writes to a
// buffer so the real completion line can be read back.
import { Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import type * as LoggerModuleNs from "../lib/logger.js";

type LoggerModule = typeof LoggerModuleNs;

const lines: string[] = [];

vi.mock("../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<LoggerModule>();
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  return { ...actual, logger: actual.createLogger(stream, { level: "info" }) };
});

const { app } = await import("../app.js");
const { sanitizeUrl } = await import("./request-logger.middleware.js");

describe("request log redaction", () => {
  it("does not log the search value of GET /api/v1/students", async () => {
    lines.length = 0;
    await request(app).get("/api/v1/students?search=a@b.c&page=2");

    const output = lines.join("");
    expect(output).toContain("/api/v1/students");
    expect(output).not.toContain("a@b.c");
    expect(output).not.toContain("a%40b.c");
    expect(output).toContain("page=2");
  });

  it.each([
    ["/api/v1/students?search=a%40b.c", "/api/v1/students?search=[redacted]"],
    ["/api/v1/users?q=Jane+Doe&limit=5", "/api/v1/users?q=[redacted]&limit=5"],
    ["/api/v1/users?EMAIL=x@y.z", "/api/v1/users?EMAIL=[redacted]"],
    ["/api/v1/users?%71=Jane", "/api/v1/users?%71=[redacted]"],
    ["/api/v1/users?q", "/api/v1/users?q=[redacted]"],
    ["/api/v1/users?%E0=1", "/api/v1/users?%E0=1"],
    ["/api/v1/students", "/api/v1/students"],
    ["/api/auth/verify-email?token=abc", "/api/auth/verify-email"],
    ["/health?x=1", "/health?x=1"],
  ])("sanitizeUrl(%s)", (url, expected) => {
    expect(sanitizeUrl(url)).toBe(expected);
  });
});
