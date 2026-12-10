// AKK-810 (Aegis): the same object key can exist in the own and the firm
// bucket after a migration. The queue must hold one row per (key, bucket), so
// a pending own-bucket row never swallows the firm-bucket deletion.
import { describe, expect, it, vi } from "vitest";
import { getTableConfig } from "drizzle-orm/pg-core";

vi.mock("../../db/db.js", () => ({ db: {} }));

import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import { addS3DocumentsToDeletionQueue } from "../../lib/service-helpers.js";

describe("s3_deletion_queues uniqueness", () => {
  it("is unique on (object_key, bucket) with NULL counted as a value, not on object_key alone", () => {
    const cfg = getTableConfig(s3DeletionQueuesTable);
    const uniques = cfg.uniqueConstraints.map((u) => ({
      cols: u.columns.map((c) => c.name),
      nullsNotDistinct: u.nullsNotDistinct,
    }));
    expect(uniques).toEqual([
      { cols: ["object_key", "bucket"], nullsNotDistinct: true },
    ]);
    expect(
      s3DeletionQueuesTable.objectKey.isUnique,
    ).toBe(false);
  });

  it("account erasure queues a firm document with its bucket", async () => {
    const values = vi.fn().mockResolvedValue(undefined);
    const executor = { insert: () => ({ values }) } as never;

    await addS3DocumentsToDeletionQueue(
      [
        { key: "private/students/s/documents/a.pdf", bucket: "firm-bucket" },
        { key: "private/students/s/documents/b.pdf", bucket: null },
        "private/students/s/documents/c.pdf",
      ],
      executor,
    );

    expect(values).toHaveBeenCalledWith([
      { objectKey: "private/students/s/documents/a.pdf", bucket: "firm-bucket" },
      { objectKey: "private/students/s/documents/b.pdf" },
      { objectKey: "private/students/s/documents/c.pdf" },
    ]);
  });
});
