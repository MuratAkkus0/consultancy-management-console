// Mailer: nodemailer is mocked, so no SMTP connection is ever opened. Covers
// the "not configured" guard, transport options, the From header and verify.
import { afterEach, describe, expect, it, vi } from "vitest";

const smtpEnv = {
  SMTP_HOST: "smtp.example.test",
  SMTP_PORT: 2525,
  SMTP_SECURE: false,
  SMTP_USER: "mailer",
  SMTP_PASS: "secret",
  SMTP_FROM: "no-reply@example.test",
};

const loadMailer = async (env: Partial<typeof smtpEnv>) => {
  vi.resetModules();
  const transport = {
    sendMail: vi.fn(() => Promise.resolve({})),
    verify: vi.fn(() => Promise.resolve(true)),
  };
  const createTransport = vi.fn(() => transport);
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  vi.doMock("nodemailer", () => ({ default: { createTransport } }));
  vi.doMock("../../config/env.js", () => ({ env }));
  vi.doMock("../logger.js", () => ({ logger: { child: () => log } }));
  const mailer = await import("./mailer.js");
  return { mailer, transport, createTransport, log };
};

const message = {
  to: "student@example.test",
  subject: "Hello",
  text: "hi",
  html: "<p>hi</p>",
};

afterEach(() => {
  vi.doUnmock("nodemailer");
  vi.doUnmock("../../config/env.js");
  vi.doUnmock("../logger.js");
});

describe("mailer without SMTP config", () => {
  it.each(["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"] as const)(
    "is not configured when %s is missing",
    async (key) => {
      const { mailer } = await loadMailer({ ...smtpEnv, [key]: undefined });
      expect(mailer.isEmailConfigured).toBe(false);
    },
  );

  it("sendMail rejects and never creates a transport", async () => {
    const { mailer, createTransport } = await loadMailer({});

    await expect(mailer.sendMail(message)).rejects.toThrow(
      /Email is not configured/,
    );
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("verifyMailer only warns", async () => {
    const { mailer, createTransport, log } = await loadMailer({});

    await mailer.verifyMailer();

    expect(log.warn).toHaveBeenCalledOnce();
    expect(createTransport).not.toHaveBeenCalled();
  });
});

describe("mailer with SMTP config", () => {
  it("creates the transport from env once and sends with the configured From", async () => {
    const { mailer, transport, createTransport } = await loadMailer(smtpEnv);
    expect(mailer.isEmailConfigured).toBe(true);

    await mailer.sendMail(message);
    await mailer.sendMail({ ...message, to: ["a@x.test", "b@x.test"] });

    expect(createTransport).toHaveBeenCalledOnce();
    expect(createTransport).toHaveBeenCalledWith({
      host: "smtp.example.test",
      port: 2525,
      secure: false,
      auth: { user: "mailer", pass: "secret" },
    });
    expect(transport.sendMail).toHaveBeenNthCalledWith(1, {
      from: "no-reply@example.test",
      ...message,
    });
    expect(transport.sendMail).toHaveBeenNthCalledWith(2, {
      from: "no-reply@example.test",
      ...message,
      to: ["a@x.test", "b@x.test"],
    });
  });

  it("propagates a send failure to the caller", async () => {
    const { mailer, transport } = await loadMailer(smtpEnv);
    transport.sendMail.mockRejectedValueOnce(new Error("550 rejected"));

    await expect(mailer.sendMail(message)).rejects.toThrow("550 rejected");
  });

  it("verifyMailer logs success", async () => {
    const { mailer, transport, log } = await loadMailer(smtpEnv);

    await mailer.verifyMailer();

    expect(transport.verify).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith("SMTP connection verified");
    expect(log.error).not.toHaveBeenCalled();
  });

  it("verifyMailer logs and swallows a verification failure", async () => {
    const { mailer, transport, log } = await loadMailer(smtpEnv);
    const err = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    transport.verify.mockRejectedValueOnce(err);

    await expect(mailer.verifyMailer()).resolves.toBeUndefined();

    expect(log.error).toHaveBeenCalledWith(
      { errCode: "ECONNREFUSED" },
      "SMTP verification failed",
    );
  });
});

describe("MAIL_RECIPIENT_ALLOWLIST", () => {
  const withList = (list?: string[]) =>
    loadMailer({
      ...smtpEnv,
      MAIL_RECIPIENT_ALLOWLIST: list,
    } as Partial<typeof smtpEnv>);

  it("sends to an allowed full address, case-insensitively", async () => {
    const { mailer, transport } = await withList(["a@demo.example.test"]);
    await mailer.sendMail({ ...message, to: "A@Demo.Example.Test" });
    expect(transport.sendMail).toHaveBeenCalledTimes(1);
  });

  it.each(["@demo.example.test", "demo.example.test"])(
    "sends to any address of the domain entry %s",
    async (entry) => {
      const { mailer, transport } = await withList([entry]);
      await mailer.sendMail({ ...message, to: "x@DEMO.example.test" });
      expect(transport.sendMail).toHaveBeenCalledTimes(1);
    },
  );

  it("sends nothing and does not throw when every recipient is dropped", async () => {
    const { mailer, transport, log } = await withList(["a@demo.example.test"]);
    await expect(
      mailer.sendMail({ ...message, to: "prospect@other.example.test" }),
    ).resolves.toBeUndefined();
    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(log.warn.mock.calls);
    expect(logged).toContain("other.example.test");
    expect(logged).not.toContain("prospect@");
  });

  it("keeps the allowed recipients of a mixed list", async () => {
    const { mailer, transport, log } = await withList(["@demo.example.test"]);
    await mailer.sendMail({
      ...message,
      to: ["ok@demo.example.test", "no@other.example.test"],
    });
    expect(transport.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: ["ok@demo.example.test"] }),
    );
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it.each([
    "x@evil.test,y@demo.example.test",
    "x@evil.test;y@demo.example.test",
    "x@evil.test, y@demo.example.test",
    "Eve <y@demo.example.test>",
    '"a@evil.test"@demo.example.test',
    "a@b@demo.example.test",
    "x@evil.test y@demo.example.test",
  ])("rejects multi-address or non-plain recipient %j", async (to) => {
    const { mailer, transport } = await withList(["@demo.example.test"]);
    await mailer.sendMail({ ...message, to });
    expect(transport.sendMail).not.toHaveBeenCalled();
  });

  it("does not filter when the list is unset", async () => {
    const { mailer, transport, log } = await withList(undefined);
    await mailer.sendMail({ ...message, to: "anyone@other.example.test" });
    expect(transport.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "anyone@other.example.test" }),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });
});
