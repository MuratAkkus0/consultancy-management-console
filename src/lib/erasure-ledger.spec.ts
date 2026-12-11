// Erasure ledger file handling (AKK-542, fix-plan §2 F7 tests 2 and 3 at unit
// level). Real files in a temp directory; only env is mocked.
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(
  (): { NODE_ENV: string; ERASURE_LEDGER_PATH: string | undefined } => ({
    NODE_ENV: "test",
    ERASURE_LEDGER_PATH: undefined,
  }),
);
vi.mock("../config/env.js", () => ({ env }));

const {
  LedgerCorruptError,
  LedgerPathMissingError,
  appendErasure,
  ensureLedger,
  parseLedger,
  pruneLedger,
  readLedger,
  resolveLedgerPath,
  serializeEntry,
} = await import("./erasure-ledger.js");

const A = "0b5c4a0e-6f2c-4c3e-9a51-3f1f1b2a7c01";
const B = "7d0c9e3a-1b2c-4d5e-8f60-718293a4b5c6";
const mode = async (p: string) => (await stat(p)).mode & 0o777;
const line = (o: Record<string, unknown>) => `${JSON.stringify(o)}\n`;
const valid = {
  v: 1,
  ts: "2026-12-06T10:00:00.000Z",
  userId: A,
  role: "student",
  action: "anonymize",
};

let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "erasure-ledger-"));
  path = join(dir, "state", "erasure-ledger.jsonl");
  env.NODE_ENV = "test";
  env.ERASURE_LEDGER_PATH = undefined;
});

afterEach(async () => {
  await chmod(join(dir, "state"), 0o700).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

describe("resolveLedgerPath", () => {
  it("returns the configured path", () => {
    env.ERASURE_LEDGER_PATH = "/home/cmp_x/state/erasure-ledger.jsonl";
    expect(resolveLedgerPath()).toBe("/home/cmp_x/state/erasure-ledger.jsonl");
  });

  it("is undefined (ledger disabled) outside production", () => {
    expect(resolveLedgerPath()).toBeUndefined();
  });

  it("throws in production when the path is unset", () => {
    env.NODE_ENV = "production";
    expect(() => resolveLedgerPath()).toThrow(LedgerPathMissingError);
  });
});

describe("ensureLedger", () => {
  it("creates the directory (700) and the file (600), empty", async () => {
    await ensureLedger(path);

    expect(await mode(join(dir, "state"))).toBe(0o700);
    expect(await mode(path)).toBe(0o600);
    expect(await readFile(path, "utf8")).toBe("");
  });

  it("is idempotent and keeps existing lines", async () => {
    await ensureLedger(path);
    await appendErasure({ userId: A, role: "student" }, { path });
    await ensureLedger(path);

    expect(await readLedger(path)).toHaveLength(1);
  });

  it("narrows a widened file mode back to 600", async () => {
    await ensureLedger(path);
    await chmod(path, 0o644);

    await ensureLedger(path);

    expect(await mode(path)).toBe(0o600);
  });
});

describe("appendErasure", () => {
  it("writes one line per erasure with exactly v, ts, userId, role, action (mode 600)", async () => {
    await ensureLedger(path);
    const now = new Date("2026-12-06T10:00:00.000Z");

    await expect(
      appendErasure({ userId: A, role: "student" }, { path, now }),
    ).resolves.toBe(true);
    await appendErasure({ userId: B, role: "consultant" }, { path, now });

    const text = await readFile(path, "utf8");
    const lines = text.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual(valid);
    for (const l of lines) {
      expect(Object.keys(JSON.parse(l) as object)).toEqual([
        "v",
        "ts",
        "userId",
        "role",
        "action",
      ]);
    }
    // F7 test 2: no e-mail, no name, only the five keys.
    expect(text).not.toContain("@");
    expect(text).not.toMatch(/name|mail|Deleted User/i);
    expect(await mode(path)).toBe(0o600);
  });

  it("creates a missing file with mode 600 when the directory exists", async () => {
    await mkdir(join(dir, "state"), { mode: 0o700 });

    await appendErasure({ userId: A, role: "admin" }, { path });

    expect(await mode(path)).toBe(0o600);
    expect(await readLedger(path)).toHaveLength(1);
  });

  it("rejects when the directory is missing (fail closed)", async () => {
    await expect(
      appendErasure({ userId: A, role: "student" }, { path }),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.getuid?.() === 0)(
    "rejects when the file is read-only (F7 test 3, unit level)",
    async () => {
      await ensureLedger(path);
      await chmod(path, 0o400);

      await expect(
        appendErasure({ userId: A, role: "student" }, { path }),
      ).rejects.toMatchObject({ code: "EACCES" });
      expect(await readFile(path, "utf8")).toBe("");
    },
  );

  it("refuses to write an entry the replay would reject", async () => {
    await ensureLedger(path);

    await expect(
      appendErasure({ userId: "not-a-uuid", role: "student" }, { path }),
    ).rejects.toThrow("refusing to write an invalid ledger entry");
    expect(await readFile(path, "utf8")).toBe("");
  });

  it("is a no-op outside production when no path is configured", async () => {
    await expect(appendErasure({ userId: A, role: "student" })).resolves.toBe(
      false,
    );
  });

  it("uses ERASURE_LEDGER_PATH by default", async () => {
    await ensureLedger(path);
    env.ERASURE_LEDGER_PATH = path;

    await appendErasure({ userId: A, role: "student" });

    expect(await readLedger(path)).toHaveLength(1);
  });

  it("throws in production when no path is configured", () => {
    env.NODE_ENV = "production";
    expect(() => appendErasure({ userId: A, role: "student" })).toThrow(
      LedgerPathMissingError,
    );
  });
});

describe("document-purge entries (AKK-813)", () => {
  it("appendErasure writes the purge_documents action and parseLedger accepts it", async () => {
    await ensureLedger(path);
    await appendErasure(
      { userId: A, role: "student", action: "purge_documents" },
      { path },
    );
    const [entry] = await readLedger(path);
    expect(entry).toMatchObject({ userId: A, action: "purge_documents" });
  });

  it("an unknown action is still a corrupt line", () => {
    expect(() => parseLedger(line({ ...valid, action: "delete_all" }))).toThrow(
      LedgerCorruptError,
    );
    expect(() => parseLedger(line({ ...valid, action: 1 }))).toThrow(
      LedgerCorruptError,
    );
  });
});

describe("storage deletion pending (AKK-820)", () => {
  beforeEach(() => {
    env.ERASURE_LEDGER_PATH = join(tmpdir(), "unused");
  });

  it("writes the extra key only when asked and the line parses back", async () => {
    const d = await mkdtemp(join(tmpdir(), "ledger-pending-"));
    const p = join(d, "l.jsonl");
    try {
      await appendErasure({ userId: A, role: "student" }, { path: p });
      await appendErasure(
        { userId: B, role: "student", storageDeletionPending: true },
        { path: p },
      );
      const lines = (await readFile(p, "utf8")).trim().split("\n");
      expect(Object.keys(JSON.parse(lines[0]!))).toEqual([
        "v",
        "ts",
        "userId",
        "role",
        "action",
      ]);
      expect(JSON.parse(lines[1]!)).toMatchObject({
        userId: B,
        storage: "deletion_pending",
      });
      const parsed = parseLedger(`${lines.join("\n")}\n`);
      expect(parsed[1]!.storage).toBe("deletion_pending");
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });

  it("rejects any other value or extra key", () => {
    expect(() => parseLedger(line({ ...valid, storage: "done" }))).toThrow(
      LedgerCorruptError,
    );
    expect(() =>
      parseLedger(line({ ...valid, storage: "deletion_pending", x: 1 })),
    ).toThrow(LedgerCorruptError);
  });
});

describe("parseLedger", () => {
  it("parses well-formed lines and an empty ledger", () => {
    expect(parseLedger("")).toEqual([]);
    expect(parseLedger(line(valid) + line({ ...valid, userId: B }))).toEqual([
      valid,
      { ...valid, userId: B },
    ]);
  });

  it("round-trips serializeEntry", () => {
    const entry = { ...valid, role: "admin" } as Parameters<
      typeof serializeEntry
    >[0];
    expect(parseLedger(`${serializeEntry(entry)}\n`)).toEqual([entry]);
  });

  const secret = "max.mustermann@example.com";
  it.each([
    ["torn last line", line(valid) + `{"v":1,"ts":"${secret}`, 2],
    ["not JSON", `${secret}\n`, 1],
    ["blank line", line(valid) + "\n" + line(valid), 2],
    ["an extra key", line({ ...valid, email: secret }), 1],
    [
      "a missing key",
      line({ v: 1, ts: valid.ts, userId: A, role: "student" }),
      1,
    ],
    ["a wrong version", line({ ...valid, v: 2 }), 1],
    ["a non-UUID user id", line({ ...valid, userId: secret }), 1],
    ["an unknown role", line({ ...valid, role: "root" }), 1],
    ["an unknown action", line({ ...valid, action: "delete" }), 1],
    [
      "a non-UTC timestamp",
      line({ ...valid, ts: "2026-12-06T10:00:00+01:00" }),
      1,
    ],
    ["an impossible date", line({ ...valid, ts: "2026-13-45T10:00:00Z" }), 1],
    ["an array", "[1,2,3]\n", 1],
    ["null", "null\n", 1],
  ])("rejects %s with the line number only", (_label, text, lineNumber) => {
    let caught: unknown;
    try {
      parseLedger(text);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LedgerCorruptError);
    const err = caught as InstanceType<typeof LedgerCorruptError>;
    expect(err.lineNumber).toBe(lineNumber);
    expect(err.message).toBe(`erasure ledger line ${lineNumber} is invalid`);
    expect(err.message).not.toContain("@");
  });
});

describe("readLedger", () => {
  it("treats a missing file as an empty ledger", async () => {
    await expect(readLedger(path)).resolves.toEqual([]);
  });

  it("rethrows other errors", async () => {
    await mkdir(path, { recursive: true });
    await expect(readLedger(path)).rejects.toMatchObject({ code: "EISDIR" });
  });
});

describe("pruneLedger", () => {
  const now = new Date("2026-12-31T00:00:00.000Z");
  const at = (ts: string, userId = A) => line({ ...valid, ts, userId });

  it("drops entries older than 30 days and keeps the rest (file stays 600)", async () => {
    await ensureLedger(path);
    await writeFile(
      path,
      at("2026-11-30T23:59:59.000Z") + // 30 days + 1 s: pruned
        at("2026-12-01T00:00:00.000Z", B) + // exactly 30 days: kept
        at("2026-12-30T00:00:00.000Z"),
    );

    await expect(pruneLedger(path, { now })).resolves.toEqual({
      kept: 2,
      pruned: 1,
    });

    const entries = await readLedger(path);
    expect(entries.map((e) => e.ts)).toEqual([
      "2026-12-01T00:00:00.000Z",
      "2026-12-30T00:00:00.000Z",
    ]);
    expect(await mode(path)).toBe(0o600);
  });

  it("leaves the file untouched when nothing is old enough", async () => {
    await ensureLedger(path);
    const text = at("2026-12-30T00:00:00.000Z");
    await writeFile(path, text);
    const before = (await stat(path)).ino;

    await expect(pruneLedger(path, { now })).resolves.toEqual({
      kept: 1,
      pruned: 0,
    });
    expect((await stat(path)).ino).toBe(before);
    expect(await readFile(path, "utf8")).toBe(text);
  });

  it("drops nothing and throws on a corrupt line", async () => {
    await ensureLedger(path);
    const text = at("2026-01-01T00:00:00.000Z") + "garbage\n";
    await writeFile(path, text);

    await expect(pruneLedger(path, { now })).rejects.toBeInstanceOf(
      LedgerCorruptError,
    );
    expect(await readFile(path, "utf8")).toBe(text);
  });

  it("uses the 30-day default and the current time", async () => {
    await ensureLedger(path);
    await writeFile(path, at("2020-01-01T00:00:00.000Z"));

    await expect(pruneLedger(path)).resolves.toEqual({ kept: 0, pruned: 1 });
    expect(await readFile(path, "utf8")).toBe("");
  });

  it("loses no line when appends and a prune run concurrently", async () => {
    await ensureLedger(path);
    await writeFile(path, at("2020-01-01T00:00:00.000Z"));
    const ids = Array.from(
      { length: 20 },
      (_, i) => `0b5c4a0e-6f2c-4c3e-9a51-${String(i).padStart(12, "0")}`,
    );

    await Promise.all([
      ...ids
        .slice(0, 10)
        .map((userId) => appendErasure({ userId, role: "student" }, { path })),
      pruneLedger(path),
      ...ids
        .slice(10)
        .map((userId) => appendErasure({ userId, role: "student" }, { path })),
    ]);

    const entries = await readLedger(path);
    expect(entries.map((e) => e.userId).sort()).toEqual([...ids].sort());
  });
});
