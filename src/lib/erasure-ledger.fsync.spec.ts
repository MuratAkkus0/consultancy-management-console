// appendErasure must fsync the line before it returns (and so before the
// erasure transaction commits). node:fs/promises is replaced by a recorder.
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("node:fs/promises");
  vi.doUnmock("../config/env.js");
});

describe("appendErasure durability", () => {
  it("writes, fsyncs, then closes; a failed fsync rejects", async () => {
    vi.resetModules();
    const calls: string[] = [];
    let failSync = false;
    const handle = {
      write: vi.fn((data: string) => {
        calls.push(`write:${data.endsWith("\n") ? "line" : "partial"}`);
        return Promise.resolve();
      }),
      sync: vi.fn(() => {
        calls.push("sync");
        return failSync
          ? Promise.reject(Object.assign(new Error("EIO"), { code: "EIO" }))
          : Promise.resolve();
      }),
      close: vi.fn(() => {
        calls.push("close");
        return Promise.resolve();
      }),
    };
    vi.doMock("node:fs/promises", () => ({
      open: vi.fn((_p: string, _flags: number, mode: number) => {
        calls.push(`open:${mode.toString(8)}`);
        return Promise.resolve(handle);
      }),
      mkdir: vi.fn(),
      readFile: vi.fn(),
      rename: vi.fn(),
    }));
    vi.doMock("../config/env.js", () => ({ env: { NODE_ENV: "test" } }));
    const { appendErasure } = await import("./erasure-ledger.js");
    const entry = {
      userId: "0b5c4a0e-6f2c-4c3e-9a51-3f1f1b2a7c01",
      role: "student" as const,
    };

    await expect(appendErasure(entry, { path: "/l.jsonl" })).resolves.toBe(
      true,
    );
    expect(calls).toEqual(["open:600", "write:line", "sync", "close"]);

    calls.length = 0;
    failSync = true;
    await expect(
      appendErasure(entry, { path: "/l.jsonl" }),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(calls).toEqual(["open:600", "write:line", "sync", "close"]);
  });
});
