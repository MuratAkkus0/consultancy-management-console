import { describe, expect, it, vi } from "vitest";
import {
  createLogin,
  DemoLoginError,
  expireLogins,
  listLogins,
  revokeLogin,
  type DemoLoginDeps,
  type LoginState,
} from "./core.js";

const PASSWORD = "Zx9-test-only-password-not-real-0001";
const T0 = new Date("2026-12-20T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const makeDeps = (over: Partial<DemoLoginDeps> = {}, initial?: LoginState) => {
  let state: LoginState = initial ?? { logins: [] };
  let nowMs = T0.getTime();
  const deps = {
    config: {
      enabled: true,
      webHost: "demo.akkusstudio.com",
      webUrl: "https://demo.akkusstudio.com",
      credentialTo: "owner@mail.akkusstudio.com",
    },
    readState: vi.fn(() => Promise.resolve(structuredClone(state))),
    writeState: vi.fn((s: LoginState) => {
      state = structuredClone(s);
      return Promise.resolve();
    }),
    createUser: vi.fn(() => Promise.resolve(undefined)),
    deactivateUser: vi.fn(() => Promise.resolve(true)),
    deleteSessions: vi.fn(() => Promise.resolve(undefined)),
    lastSessionAt: vi.fn(() => Promise.resolve(null)),
    userStatus: vi.fn(() => Promise.resolve("active")),
    isRecipientAllowed: vi.fn(() => true),
    sendMail: vi.fn(() => Promise.resolve(undefined)),
    generatePassword: () => PASSWORD,
    now: () => new Date(nowMs),
    ...over,
  } satisfies DemoLoginDeps;
  return {
    deps,
    getState: () => state,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
};

describe("guards", () => {
  it("refuses on any other host", async () => {
    const { deps } = makeDeps();
    deps.config.webHost = "app.example.com";
    await expect(createLogin(deps, { label: "p01" })).rejects.toThrow(
      /demo installation only/,
    );
    await expect(listLogins(deps)).rejects.toThrow(DemoLoginError);
    expect(deps.createUser).not.toHaveBeenCalled();
  });

  it("refuses unless DEMO_LOGIN_ENABLED is true", async () => {
    const { deps } = makeDeps();
    deps.config.enabled = false;
    await expect(expireLogins(deps)).rejects.toThrow(/DEMO_LOGIN_ENABLED/);
    await expect(revokeLogin(deps, { label: "p01" })).rejects.toThrow(
      DemoLoginError,
    );
  });

  it.each(["p1", "p001", "x01", "P01", undefined])(
    "rejects label %s",
    async (label) => {
      const { deps } = makeDeps();
      await expect(createLogin(deps, { label })).rejects.toThrow(/--label/);
    },
  );

  it.each(["0", "31", "x", "1.5"])("rejects --days %s", async (days) => {
    const { deps } = makeDeps();
    await expect(createLogin(deps, { label: "p01", days })).rejects.toThrow(
      /--days/,
    );
  });

  it("rejects a role other than admin", async () => {
    const { deps } = makeDeps();
    await expect(
      createLogin(deps, { label: "p01", role: "student" }),
    ).rejects.toThrow(/--role/);
  });

  it("needs DEMO_LOGIN_CREDENTIAL_TO and an allowlisted address", async () => {
    const a = makeDeps();
    a.deps.config.credentialTo = undefined;
    await expect(createLogin(a.deps, { label: "p01" })).rejects.toThrow(
      /CREDENTIAL_TO is not set/,
    );
    const b = makeDeps({ isRecipientAllowed: vi.fn(() => false) });
    await expect(createLogin(b.deps, { label: "p01" })).rejects.toThrow(
      /ALLOWLIST/,
    );
    expect(b.deps.createUser).not.toHaveBeenCalled();
  });
});

describe("create", () => {
  it("creates the user, stores expiry, mails the password, prints no secret", async () => {
    const { deps, getState } = makeDeps();
    const out = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const result = await createLogin(deps, { label: "p01" });

    expect(result).toEqual({
      label: "p01",
      user: "p01@demo.akkusstudio.com",
      expiresAt: new Date(T0.getTime() + 14 * DAY).toISOString(),
    });
    expect(deps.createUser).toHaveBeenCalledWith(
      expect.objectContaining({
        email: "p01@demo.akkusstudio.com",
        name: "Demo Zugang p01",
        role: "admin",
      }),
    );
    expect(getState().logins).toHaveLength(1);
    expect(deps.sendMail).toHaveBeenCalledTimes(1);
    const mail = vi.mocked(deps.sendMail).mock.calls[0]![0];
    expect(mail.to).toBe("owner@mail.akkusstudio.com");
    expect(mail.subject).toBe("Demo-Zugang p01");
    expect(mail.text).toContain(PASSWORD);
    expect(mail.text).toContain("https://demo.akkusstudio.com");
    expect(mail.text).toContain("p01@demo.akkusstudio.com");
    expect(mail.text).toContain("UTC");

    // The password is in the mail only: not in the result, state, stdout/err.
    const everywhere = JSON.stringify([
      result,
      getState(),
      out.mock.calls,
      err.mock.calls,
    ]);
    expect(everywhere).not.toContain(PASSWORD);
    out.mockRestore();
    err.mockRestore();
  });

  it("honours --days", async () => {
    const { deps } = makeDeps();
    const r = await createLogin(deps, { label: "p02", days: "3" });
    expect(r.expiresAt).toBe(new Date(T0.getTime() + 3 * DAY).toISOString());
  });

  it("allows only one active prospect login at a time", async () => {
    const { deps } = makeDeps();
    await createLogin(deps, { label: "p01" });
    await expect(createLogin(deps, { label: "p02" })).rejects.toThrow(
      /one prospect at a time/,
    );
    expect(deps.createUser).toHaveBeenCalledTimes(1);
  });

  it("allows the next login after a revoke, but not a reused label", async () => {
    const { deps } = makeDeps();
    await createLogin(deps, { label: "p01" });
    await revokeLogin(deps, { label: "p01" });
    await expect(createLogin(deps, { label: "p01" })).rejects.toThrow(
      /used before/,
    );
    await expect(createLogin(deps, { label: "p02" })).resolves.toBeDefined();
  });

  it("revokes an expired login first, then allows a new one", async () => {
    const { deps, advance } = makeDeps();
    await createLogin(deps, { label: "p01", days: "1" });
    advance(2 * DAY);
    await createLogin(deps, { label: "p02" });
    expect(deps.deactivateUser).toHaveBeenCalledWith("p01@demo.akkusstudio.com");
  });

  it("revokes the login again when the mail fails, without leaking the password", async () => {
    const { deps, getState } = makeDeps({
      sendMail: vi.fn(() =>
        Promise.reject(new Error(`smtp down while sending ${PASSWORD}`)),
      ),
    });
    const error = await createLogin(deps, { label: "p01" }).catch((e) => e);
    expect(error).toBeInstanceOf(DemoLoginError);
    expect(error.message).not.toContain(PASSWORD);
    expect(deps.deactivateUser).toHaveBeenCalled();
    expect(getState().logins[0]?.revokedAt).toBeDefined();
  });
});

describe("revoke, expire, list", () => {
  it("revoke deactivates the user and deletes all sessions", async () => {
    const { deps, getState } = makeDeps();
    await createLogin(deps, { label: "p01" });
    await revokeLogin(deps, { label: "p01" });
    expect(deps.deactivateUser).toHaveBeenCalledWith("p01@demo.akkusstudio.com");
    expect(deps.deleteSessions).toHaveBeenCalledWith("p01@demo.akkusstudio.com");
    expect(getState().logins[0]?.revokedAt).toBeDefined();
  });

  it("revoke of an unknown label fails", async () => {
    const { deps } = makeDeps();
    await expect(revokeLogin(deps, { label: "p09" })).rejects.toThrow(
      /No login p09/,
    );
  });

  it("expire revokes only logins past expiry and is idempotent", async () => {
    const { deps, advance } = makeDeps();
    await createLogin(deps, { label: "p01", days: "1" });
    expect(await expireLogins(deps)).toEqual({ expired: 0 });
    advance(2 * DAY);
    expect(await expireLogins(deps)).toEqual({ expired: 1 });
    expect(await expireLogins(deps)).toEqual({ expired: 0 });
    expect(deps.deleteSessions).toHaveBeenCalledTimes(1);
  });

  it("list shows label, dates, status and last session, nothing secret", async () => {
    const { deps, advance } = makeDeps({
      lastSessionAt: vi.fn(() => Promise.resolve(new Date("2026-12-21T08:00:00Z"))),
    });
    await createLogin(deps, { label: "p01", days: "1" });
    const [active] = await listLogins(deps);
    expect(active).toEqual({
      label: "p01",
      created: T0.toISOString(),
      expires: new Date(T0.getTime() + DAY).toISOString(),
      status: "active",
      lastSession: "2026-12-21T08:00:00.000Z",
    });
    advance(2 * DAY);
    expect((await listLogins(deps))[0]?.status).toBe("expired");
    await expireLogins(deps);
    const rows = await listLogins(deps);
    expect(rows[0]?.status).toBe("revoked");
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
  });
});
