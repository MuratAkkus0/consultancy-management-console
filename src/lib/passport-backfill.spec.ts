// AKK-809: the backfill encrypts plaintext rows, keeps the plaintext column,
// can be run twice, and `verify` finds what would make dropping it unsafe.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db/db.js", async () =>
  (await import("../test/fake-db.js")).fakeDbModule(),
);

import { fakeDb, type RecordedQuery } from "../test/fake-db.js";
import {
  backfillPassportNumbers,
  clearVerifiedPlaintext,
  verifyPassportBackfill,
} from "./passport-backfill.js";
import {
  decryptPassportNumber,
  encryptPassportNumber,
} from "./passport-number.js";

interface Row {
  id: string;
  userId: string;
  plain: string | null;
  enc: Buffer | null;
  last4: string | null;
}

const rowsInDb: Row[] = [];
const uid = (n: number) => `00000000-0000-4000-8000-0000000000${n}0`;

// A tiny stateful stand-in: the select returns rows that still need work and
// the update stores the ciphertext, like Postgres would.
const wireDb = () => {
  fakeDb.on(/^select/, (q: RecordedQuery) => {
    const cursor = q.params.find(
      (p: unknown) =>
        typeof p === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(p),
    ) as string;
    return (
      rowsInDb
        .filter(
          (r) => r.id > cursor && (q.sql.includes("is null") ? !r.enc : true),
        )
        .filter((r) => r.plain ?? r.enc)
        // The fake hands rows back unmapped, keyed by the selection aliases.
        .map((r) => ({ ...r }))
    );
  });
  fakeDb.on(/^update "student_profiles"/, (q: RecordedQuery) => {
    const row = rowsInDb.find((r) => q.params.includes(r.id));
    // The clearing update has no row id: it returns the rows it touched.
    if (!row) {
      return rowsInDb
        .filter((r) => r.plain && r.enc)
        .map((r) => ({ id: r.id }));
    }
    if (row && !row.enc) {
      row.enc = q.params.find((p: unknown) => Buffer.isBuffer(p))!;
      row.last4 = q.params.find(
        (p: unknown) => typeof p === "string" && p.length === 4,
      ) as string;
    }
    return [];
  });
};

beforeEach(() => {
  fakeDb.reset();
  rowsInDb.length = 0;
  rowsInDb.push(
    { id: uid(1), userId: uid(1), plain: "U12345678", enc: null, last4: null },
    { id: uid(2), userId: uid(2), plain: "  ", enc: null, last4: null },
    { id: uid(3), userId: uid(3), plain: "P7770001", enc: null, last4: null },
  );
  wireDb();
});

describe("passport backfill", () => {
  it("encrypts rows that have plaintext and no ciphertext", async () => {
    const result = await backfillPassportNumbers({ batchSize: 1 });

    expect(result).toEqual({ encrypted: 2, skipped: 1 });
    expect(decryptPassportNumber(rowsInDb[0]!.enc!, uid(1))).toBe("U12345678");
    expect(rowsInDb[0]!.last4).toBe("5678");
    // Plaintext stays until the second migration.
    expect(rowsInDb[0]!.plain).toBe("U12345678");
    expect(rowsInDb[1]!.enc).toBeNull();
  });

  it("is idempotent: a second run writes nothing", async () => {
    await backfillPassportNumbers();
    const before = rowsInDb.map((r) => r.enc?.toString("hex"));
    fakeDb.queries = [];

    const second = await backfillPassportNumbers();

    expect(second.encrypted).toBe(0);
    expect(fakeDb.writes).toHaveLength(0);
    expect(rowsInDb.map((r) => r.enc?.toString("hex"))).toEqual(before);
  });

  it("--dry-run counts and writes nothing", async () => {
    const result = await backfillPassportNumbers({ dryRun: true });
    expect(result.encrypted).toBe(2);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

describe("passport backfill verification", () => {
  it("reports pending rows before the backfill and clean afterwards", async () => {
    const before = await verifyPassportBackfill({ batchSize: 1 });
    expect(before.pending).toBe(2);

    await backfillPassportNumbers();
    const after = await verifyPassportBackfill();
    expect(after).toEqual({
      checked: 2,
      pending: 0,
      mismatched: 0,
      undecryptable: 0,
    });
  });

  it("flags a mismatch and an undecryptable blob", async () => {
    rowsInDb[0]!.enc = encryptPassportNumber("OTHER", uid(1));
    rowsInDb[0]!.last4 = "THER";
    rowsInDb[2]!.enc = Buffer.from([1, 0, 0]);

    const result = await verifyPassportBackfill();

    expect(result.mismatched).toBe(1);
    expect(result.undecryptable).toBe(1);
  });
});

describe("clearing the plaintext", () => {
  it("refuses while rows are still pending", async () => {
    await expect(clearVerifiedPlaintext()).rejects.toThrow("not clean");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("clears only after a clean verification", async () => {
    await backfillPassportNumbers();
    fakeDb.queries = [];

    const result = await clearVerifiedPlaintext();

    expect(result).toEqual({ cleared: 2 });
    const update = fakeDb.writes[0]!;
    expect(update.sql).toMatch(/"passport_number" = \$1/);
    expect(update.sql).toMatch(/"passport_number_enc" is not null/);
  });
});
