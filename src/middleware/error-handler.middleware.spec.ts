import { Writable } from "node:stream";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

// The real better-auth config runs end to end; only its storage is swapped for
// the in-memory adapter so the suite never needs Postgres.
const h = vi.hoisted(() => {
  const store: Record<string, Record<string, unknown>[]> = {
    user: [],
    session: [],
    account: [],
    verification: [],
  };
  const lines: { level: number; msg: string }[] = [];
  const userStatus: { value: string | undefined } = { value: "active" };
  return { store, lines, userStatus };
});

vi.mock("better-auth/adapters/drizzle", async () => {
  const { memoryAdapter } = await import("better-auth/adapters/memory");
  return { drizzleAdapter: () => memoryAdapter(h.store) };
});

vi.mock("../db/db.js", () => ({
  db: {
    query: {
      users: {
        findFirst: () =>
          Promise.resolve(
            h.userStatus.value === undefined
              ? undefined
              : { status: h.userStatus.value },
          ),
      },
    },
  },
}));

vi.mock("../lib/email/mailer.js", () => ({ sendMail: vi.fn() }));

// Capture every log line, whatever LOG_LEVEL the test environment sets.
vi.mock("../lib/logger.js", async () => {
  const { pino } = await import("pino");
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      h.lines.push(JSON.parse(chunk.toString()) as { level: number; msg: string });
      done();
    },
  });
  return { logger: pino({ level: "trace", base: null }, sink) };
});

const { app } = await import("../app.js");
const { auth } = await import("../lib/auth.js");
const { APIError } = await import("better-auth");
const { errorHandler } = await import("./error-handler.middleware.js");

const EMAIL = "student@example.com";
const PASSWORD = "correct-horse-battery";

const PINO_WARN = 40;
const PINO_ERROR = 50;

const completionLine = (status: number) =>
  h.lines.find((l) => l.msg === `POST /api/auth/sign-in/email ${status}`);

const signIn = (password: string) =>
  request(app)
    .post("/api/auth/sign-in/email")
    .set("Origin", "http://localhost:3000")
    .send({ email: EMAIL, password });

beforeAll(async () => {
  h.userStatus.value = "active";
  await auth.api.signUpEmail({
    body: {
      email: EMAIL,
      password: PASSWORD,
      name: "Test Student",
      firstName: "Test",
      lastName: "Student",
    },
  });
});

afterEach(() => {
  h.lines.length = 0;
  h.userStatus.value = "active";
});

describe("better-auth errors through the express error handler", () => {
  it("signs in an active user with the right password", async () => {
    const res = await signIn(PASSWORD);

    expect(res.status).toBe(200);
  });

  it("answers a wrong password with 401, not 500", async () => {
    const res = await signIn("wrong-password");

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({
      message: "Invalid email or password",
      code: "INVALID_EMAIL_OR_PASSWORD",
    });
    expect(JSON.stringify(res.body)).not.toMatch(/stack|at .*\.js/);
  });

  it.each(["inactive", "soft_deleted", "deleted"])(
    "keeps refusing a %s account with 403",
    async (status) => {
      h.userStatus.value = status;

      const res = await signIn(PASSWORD);

      expect(res.status).toBe(403);
      expect(res.body.message).toBe("Account is not active.");
      expect(res.headers["set-cookie"] ?? []).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/session_token=[^;]+/)]),
      );
    },
  );

  it("refuses with 403 when the user row cannot be found", async () => {
    h.userStatus.value = undefined;

    const res = await signIn(PASSWORD);

    expect(res.status).toBe(403);
  });

  it("logs a 4xx auth failure at warn, not error", async () => {
    await signIn("wrong-password");

    const line = completionLine(401);
    expect(line?.level).toBe(PINO_WARN);
    expect(h.lines.some((l) => l.level >= PINO_ERROR)).toBe(false);
  });
});

describe("error handler", () => {
  const appWith = async (err: unknown) => {
    const { default: express } = await import("express");
    const local = express();
    local.get("/", () => {
      throw err;
    });
    local.use(errorHandler);
    return local;
  };

  it("answers an APIError that reaches express with its own status", async () => {
    const err = new APIError("UNAUTHORIZED", {
      message: "Invalid email or password",
      code: "INVALID_EMAIL_OR_PASSWORD",
    });

    const res = await request(await appWith(err)).get("/");

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      error: "Invalid email or password",
      message: "Invalid email or password",
      code: "INVALID_EMAIL_OR_PASSWORD",
    });
  });

  it("hides the message of a 5xx APIError", async () => {
    const res = await request(
      await appWith(
        new APIError("INTERNAL_SERVER_ERROR", { message: "db password=x" }),
      ),
    ).get("/");

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
    expect(JSON.stringify(res.body)).not.toContain("password");
  });

  it("still answers an unknown error with a generic 500", async () => {
    const res = await request(await appWith(new Error("boom"))).get("/");

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal server error" });
  });
});
