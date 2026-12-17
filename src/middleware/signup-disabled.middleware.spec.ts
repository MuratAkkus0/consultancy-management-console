import { describe, expect, it, vi } from "vitest";
import type { Request } from "express";

const load = async (flag: boolean | undefined) => {
  vi.resetModules();
  vi.doMock("../config/env.js", () => ({
    env: { AUTH_SIGNUP_ENABLED: flag },
  }));
  return (await import("./signup-disabled.middleware.js"))
    .blockSignUpWhenDisabled;
};

const run = (mw: Awaited<ReturnType<typeof load>>, path: string) => {
  const next = vi.fn();
  mw({ path } as Request, {} as never, next);
  return next.mock.calls[0]?.[0] as { status?: number } | undefined;
};

describe("blockSignUpWhenDisabled", () => {
  it.each([true, undefined])("does nothing when the flag is %s", async (f) => {
    expect(run(await load(f), "/sign-up/email")).toBeUndefined();
  });

  it("answers 403 for sign-up paths when false", async () => {
    expect(run(await load(false), "/sign-up/email")?.status).toBe(403);
    expect(run(await load(false), "/%E0%A4%A/sign-up")?.status).toBe(403);
  });

  it("passes other paths when false", async () => {
    expect(run(await load(false), "/sign-in/email")).toBeUndefined();
  });
});
