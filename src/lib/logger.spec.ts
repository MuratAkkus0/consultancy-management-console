// AKK-142: personal data and credentials handed to a log call by hand, or by
// better-auth as `args`, must never reach the log output.
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";
import {
  authLogFields,
  errorCodes,
  serializeError,
  toAuthLogLevel,
} from "./log-fields.js";

const capture = () => {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const log = createLogger(stream, { level: "trace" });
  return { log, output: () => lines.join("") };
};

const user = {
  id: "u-1",
  email: "jane.doe@example.com",
  password: "hunter2-secret",
  phone: "+90 555 000 00 00",
  passportNumber: "U12345678",
};

describe("passport number redaction (AKK-809)", () => {
  const NUMBER = "U12345678";

  it.each([
    ["camelCase", { passportNumber: NUMBER }],
    ["snake_case", { passport_number: NUMBER }],
    ["nested one level", { profile: { passportNumber: NUMBER } }],
    ["nested snake_case", { row: { passport_number: NUMBER } }],
    [
      "nested two levels",
      { user: { studentProfile: { passportNumber: NUMBER } } },
    ],
    ["nested three levels", { a: { b: { c: { passport_number: NUMBER } } } }],
    ["ciphertext column", { profile: { passportNumberEnc: NUMBER } }],
    ["raw column", { row: { passport_number_enc: NUMBER } }],
  ])("redacts %s", (_name, payload) => {
    const { log, output } = capture();
    log.info(payload, "profile loaded");

    expect(output()).toContain("[redacted]");
    expect(output()).not.toContain(NUMBER);
  });
});

describe("logger redaction", () => {
  it("redacts user.email and user.password", () => {
    const { log, output } = capture();
    log.info({ user }, "signed in");

    expect(output()).not.toContain(user.email);
    expect(output()).not.toContain(user.password);
    expect(output()).not.toContain(user.phone);
    expect(output()).not.toContain(user.passportNumber);
    expect(output()).toContain("u-1");
  });

  it("redacts top-level and doubly nested fields", () => {
    const { log, output } = capture();
    log.info(
      {
        email: user.email,
        phone: user.phone,
        secret: "s3cr3t",
        body: { account: { password: "pw-deep", token: "tok-deep" } },
        ctx: { user: { email: "deep@example.com" } },
      },
      "x",
    );

    for (const value of [
      user.email,
      user.phone,
      "s3cr3t",
      "pw-deep",
      "tok-deep",
      "deep@example.com",
    ]) {
      expect(output()).not.toContain(value);
    }
  });

  it("redacts the user better-auth passes as args[0].user", () => {
    const { log, output } = capture();
    log.error(
      {
        args: [
          { user: { email: user.email, name: "Jane" } },
          { email: user.email },
        ],
      },
      "better-auth",
    );

    expect(output()).not.toContain(user.email);
    expect(output()).not.toContain("Jane");
  });
});

describe("errorCodes", () => {
  it("keeps only the code and SMTP response code", () => {
    const err = Object.assign(
      new Error("550 <jane.doe@example.com> rejected"),
      {
        code: "EENVELOPE",
        responseCode: 550,
        response: "550 jane.doe@example.com: user unknown",
        rejected: ["jane.doe@example.com"],
      },
    );

    expect(errorCodes(err)).toEqual({
      errCode: "EENVELOPE",
      responseCode: 550,
    });
  });

  it("uses an HTTP statusCode (web-push) as the response code", () => {
    expect(
      errorCodes({ statusCode: 410, endpoint: "https://push.example/abc" }),
    ).toEqual({ responseCode: 410 });
  });

  it("returns nothing for non-objects", () => {
    expect(errorCodes("boom")).toEqual({});
    expect(errorCodes(null)).toEqual({});
  });

  it("never writes the message of a mail error", () => {
    const { log, output } = capture();
    const err = Object.assign(
      new Error("No recipients: jane.doe@example.com"),
      {
        code: "EENVELOPE",
      },
    );
    log.error(errorCodes(err), "failed to send");

    expect(output()).not.toContain("jane.doe@example.com");
    expect(output()).toContain("EENVELOPE");
  });
});

describe("better-auth logger bridge", () => {
  it("maps pino levels onto better-auth's", () => {
    expect(toAuthLogLevel("trace")).toBe("debug");
    expect(toAuthLogLevel("debug")).toBe("debug");
    expect(toAuthLogLevel("info")).toBe("info");
    expect(toAuthLogLevel("warn")).toBe("warn");
    expect(toAuthLogLevel("error")).toBe("error");
    expect(toAuthLogLevel("fatal")).toBe("error");
  });

  it("keeps only code and status from the args", () => {
    expect(
      authLogFields([
        "context",
        { user: { email: user.email } },
        { status: "UNAUTHORIZED", body: { code: "INVALID_EMAIL_OR_PASSWORD" } },
      ]),
    ).toEqual({ status: "UNAUTHORIZED", code: "INVALID_EMAIL_OR_PASSWORD" });
    expect(authLogFields([{ code: "E1", statusCode: 500 }])).toEqual({
      code: "E1",
      status: 500,
    });
    expect(authLogFields([{ email: user.email }, null, 3])).toEqual({});
  });
});

describe("serializeError", () => {
  it("passes non-errors through", () => {
    expect(serializeError("boom")).toBe("boom");
    expect(serializeError(undefined)).toBeUndefined();
  });

  it("keeps type, message, stack and the safe codes of a plain error", () => {
    const err = Object.assign(new Error("not found"), {
      status: 404,
      statusCode: 404,
      code: "E_NF",
      secretField: "keep-out",
    });
    const out = serializeError(err) as Record<string, unknown>;

    expect(out).toMatchObject({
      type: "Error",
      message: "not found",
      code: "E_NF",
      status: 404,
      statusCode: 404,
    });
    expect(String(out.stack)).toContain("not found");
    expect(out).not.toHaveProperty("secretField");
    expect(out).not.toHaveProperty("causeCode");
  });

  it("drops params from message and stack but keeps the cause code", () => {
    const err = new Error("Failed query: select $1\nparams: a@b.c,secret", {
      cause: { code: "23505", detail: "Key (email)=(a@b.c)" },
    });
    Object.assign(err, { query: "select $1", params: ["a@b.c"] });
    const out = serializeError(err) as Record<string, unknown>;

    expect(out.message).toBe("Failed query: select $1\nparams: [redacted]");
    expect(out.query).toBe("select $1");
    expect(out.causeCode).toBe("23505");
    expect(JSON.stringify(out)).not.toContain("a@b.c");
  });

  it("reduces an already-serialized error (pino-http wraps serializers)", () => {
    const out = serializeError({
      type: "DrizzleQueryError",
      message: "Failed query: select $1\nparams: a@b.c: dup",
      stack: "Error: Failed query\nparams: a@b.c\n    at x (y.js:1:1)",
      params: ["a@b.c"],
      query: "select $1",
    }) as Record<string, unknown>;

    expect(out.message).toBe("Failed query: select $1\nparams: [redacted]");
    expect(out.stack).toBe(
      "Error: Failed query\nparams: [redacted]\n    at x (y.js:1:1)",
    );
    expect(out).not.toHaveProperty("params");
  });

  it("passes plain objects without a type through", () => {
    const value = { message: "x" };
    expect(serializeError(value)).toBe(value);
  });
});
