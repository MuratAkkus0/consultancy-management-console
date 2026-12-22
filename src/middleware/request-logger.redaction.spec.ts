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
const { requestLogger, sanitizeUrl } =
  await import("./request-logger.middleware.js");
const { errorHandler } = await import("./error-handler.middleware.js");
const { logger } = await import("../lib/logger.js");
const { default: express } = await import("express");
const { DrizzleQueryError } = await import("drizzle-orm");

const PHONE = "+90 555 111 22 33";
const EMAIL = "jane.doe@example.com";

// What drizzle throws when a write fails: the bound values are in the message.
const failedQuery = () =>
  new DrizzleQueryError(
    'update "users" set "phone" = $1, "email" = $2 where "users"."id" = $3',
    [PHONE, EMAIL, "u-1"],
    Object.assign(new Error("duplicate key value violates unique constraint"), {
      code: "23505",
      detail: `Key (email)=(${EMAIL}) already exists.`,
    }),
  );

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

  it("does not log token/code/email/q values in the completion line", async () => {
    lines.length = 0;
    await request(app).get(
      "/api/v1/public/pages/home?token=SYNTHETIC123&code=SYNTHETIC456&email=syn@example.test&q=SYNTHETICQ",
    );
    const output = lines.join("");
    expect(output).toContain("/api/v1/public/pages/home");
    for (const v of [
      "SYNTHETIC123",
      "SYNTHETIC456",
      "syn@example.test",
      "SYNTHETICQ",
    ])
      expect(output).not.toContain(v);
    for (const k of ["statusCode", "reqId", "responseTime", "method"])
      expect(output).toContain(k);
  });

  it.each([
    ["/api/v1/students?search=a%40b.c", "/api/v1/students?search=[redacted]"],
    ["/api/v1/users?q=Jane+Doe&limit=5", "/api/v1/users?q=[redacted]&limit=5"],
    ["/api/v1/users?EMAIL=x@y.z", "/api/v1/users?EMAIL=[redacted]"],
    ["/api/v1/users?%71=Jane", "/api/v1/users?%71=[redacted]"],
    ["/api/v1/users?q", "/api/v1/users?q=[redacted]"],
    ["/api/v1/users?search[]=Jane", "/api/v1/users?search[]=[redacted]"],
    ["/api/v1/users?email%5B0%5D=x", "/api/v1/users?email%5B0%5D=[redacted]"],
    ["/api/v1/users?%E0=1", "/api/v1/users?%E0=[redacted]"],
    [
      "/api/v1/public/pages/home?token=SYNTHETIC123&code=SYNTHETIC456&key=k&secret=s&password=p&session=x&page=1",
      "/api/v1/public/pages/home?token=[redacted]&code=[redacted]&key=[redacted]&secret=[redacted]&password=[redacted]&session=[redacted]&page=1",
    ],
    ["/api/v1/users?status=a%40b.c", "/api/v1/users?status=[redacted]"],
    ["/api/v1/students", "/api/v1/students"],
    ["/api/auth/verify-email?token=abc", "/api/auth/verify-email"],
    ["/health?x=1", "/health?x=1"],
  ])("sanitizeUrl(%s)", (url, expected) => {
    expect(sanitizeUrl(url)).toBe(expected);
  });
});

describe("error log redaction (QA B1)", () => {
  it("keeps query params and pg details out of a 5xx completion line", async () => {
    const mini = express();
    mini.use(requestLogger);
    mini.get("/boom", () => {
      throw failedQuery();
    });
    mini.use(errorHandler);

    lines.length = 0;
    const res = await request(mini).get("/boom");

    expect(res.status).toBe(500);
    const output = lines.join("");
    expect(output).toContain("Failed query");
    expect(output).toContain("params: [redacted]");
    expect(output).toContain('"type":"DrizzleQueryError"');
    expect(output).not.toContain(EMAIL);
    expect(output).not.toContain(PHONE);
    expect(output).not.toContain("u-1");
  });

  it("scrubs an error logged by hand through the app logger", () => {
    lines.length = 0;
    logger.error({ err: failedQuery() }, "write failed");

    const output = lines.join("");
    expect(output).toContain("params: [redacted]");
    expect(output).toContain('"causeCode":"23505"');
    expect(output).not.toContain(EMAIL);
    expect(output).not.toContain(PHONE);
  });
});
