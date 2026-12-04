// AKK-142: personal data and credentials handed to a log call by hand, or by
// better-auth as `args`, must never reach the log output.
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";
import { authLogFields, errorCodes, toAuthLogLevel } from "./log-fields.js";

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
