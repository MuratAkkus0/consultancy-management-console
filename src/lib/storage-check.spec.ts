import { describe, expect, it, vi } from "vitest";
import {
  EXIT_OK,
  EXIT_REVOKED,
  EXIT_REVOKED_TOO_LONG,
  EXIT_UNREADABLE,
  runStorageCheck,
} from "./storage-check.js";

const log = () => ({ info: vi.fn(), error: vi.fn() });
const run = (body: unknown, l = log()) =>
  runStorageCheck({ fetchHealth: () => Promise.resolve(body), log: l, delayMs: 0 });

describe("storage check exit codes", () => {
  it("0 for ok and degraded", async () => {
    expect(await run({ state: "ok" })).toBe(EXIT_OK);
    expect(await run({ state: "degraded", reason: "transient" })).toBe(EXIT_OK);
  });

  it("3 when revoked, 4 when revoked for more than 7 days", async () => {
    expect(await run({ state: "revoked", alert: false })).toBe(EXIT_REVOKED);
    expect(await run({ state: "revoked", alert: true })).toBe(EXIT_REVOKED_TOO_LONG);
  });

  it("2 when the endpoint is unreadable or the answer is unexpected", async () => {
    const fetchHealth = vi.fn().mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1"));
    const l = log();
    expect(await runStorageCheck({ fetchHealth, log: l, delayMs: 0 })).toBe(EXIT_UNREADABLE);
    expect(fetchHealth).toHaveBeenCalledTimes(3);
    expect(await run({ state: "weird" })).toBe(EXIT_UNREADABLE);
    expect(await run(null)).toBe(EXIT_UNREADABLE);
  });

  it("retries once through a restart", async () => {
    const fetchHealth = vi
      .fn()
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValue({ state: "ok" });
    expect(await runStorageCheck({ fetchHealth, log: log(), delayMs: 0 })).toBe(EXIT_OK);
  });

  it("logs state and reason code only", async () => {
    const l = log();
    await run({ state: "revoked", reason: "assume_denied", revokedSince: "2026-01-01T00:00:00.000Z", alert: false, bucket: "b" }, l);
    expect(JSON.stringify(l.error.mock.calls)).not.toContain('"b"');
  });

  it("drops an unknown reason or a bad date from the log line", async () => {
    const l = log();
    await run({ state: "revoked", reason: "arn:aws:iam::1:role/x", revokedSince: "not a date" }, l);
    expect(l.error.mock.calls[0]?.[0]).toEqual({ state: "revoked", reason: null, revokedSince: null });
  });
});
