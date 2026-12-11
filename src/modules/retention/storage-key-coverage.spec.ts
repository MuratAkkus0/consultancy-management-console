// Key-coverage guard (AKK-813, Aegis addendum B3): every table column that
// holds an S3 object key and every file that talks to S3 must be classified
// here. A new key column or a new storage caller fails this test until
// someone decides whether the retention purge has to cover it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import * as schema from "../../db/schema/index.js";

type Disposition =
  // Student data: removed by the retention purge and by erasure.
  | "purged"
  // Not student data (agency business records or site content); kept under
  // their own rules, never reachable from a student's account.
  | "not-student-data"
  // The deletion queue itself.
  | "queue";

const KEY_COLUMNS: Record<string, Disposition> = {
  "documents.document_key": "purged",
  "invoices.file_key": "not-student-data",
  "invoice_file_recoveries.old_file_key": "not-student-data",
  "invoice_file_recoveries.new_file_key": "not-student-data",
  "blog_authors.avatar_key": "not-student-data",
  "blog_posts.cover_image_key": "not-student-data",
  "s3_deletion_queues.object_key": "queue",
};

// Columns that end in "key" but are not S3 keys.
const NOT_S3 = new Set(["site_pages.page_key"]);

const STORAGE_CALLERS: Record<string, string> = {
  "src/lib/storage.ts": "the storage module itself",
  "src/lib/storage-probe.ts": "probe objects under private/_probe/",
  "src/lib/upload-verification.ts":
    "verifies uploads of documents and invoices",
  "src/modules/documents/documents.service.ts": "student documents (purged)",
  "src/modules/documents/s3_deletion_worker.service.ts":
    "drains the deletion queue",
  "src/modules/invoices/invoices.service.ts":
    "agency invoices (not student data)",
  "src/modules/site_content/site_content.service.ts":
    "site images (not student data)",
  "scripts/migrate-documents-to-firm-bucket.ts": "one-off migration copy",
};

const root = process.cwd();
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

describe("S3 key coverage", () => {
  const tables = (Object.values(schema) as unknown[]).filter(
    (v): v is PgTable => is(v, PgTable),
  );

  it("every key-bearing column is classified", () => {
    const found: string[] = [];
    for (const table of tables) {
      const cfg = getTableConfig(table);
      for (const col of cfg.columns) {
        const key = `${cfg.name}.${col.name}`;
        if (/(^|_)key(_|$)|_key$/.test(col.name) && !NOT_S3.has(key)) {
          found.push(key);
        }
      }
    }
    expect(found.sort()).toEqual(Object.keys(KEY_COLUMNS).sort());
  });

  it("no message or conversation column holds an attachment key", () => {
    for (const table of [
      schema.messagesTable,
      schema.conversationsTable,
    ] as unknown as PgTable[]) {
      const names = getTableConfig(table).columns.map((c) => c.name);
      expect(names.filter((n) => /key|attachment|file|url/.test(n))).toEqual(
        [],
      );
    }
  });

  it("every file that calls storage is known", () => {
    const files = [...walk(join(root, "src")), ...walk(join(root, "scripts"))]
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts"))
      .filter((f) => /\bstorage\.[a-zA-Z]+\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(root, f))
      .sort();
    expect(files).toEqual(Object.keys(STORAGE_CALLERS).sort());
  });

  it("the purged key column is removed by the erasure and the purge", () => {
    const helpers = readFileSync(
      join(root, "src/lib/service-helpers.ts"),
      "utf8",
    );
    const purged = Object.entries(KEY_COLUMNS).filter(
      ([, d]) => d === "purged",
    );
    expect(purged.map(([k]) => k)).toEqual(["documents.document_key"]);
    // Both paths delete the rows and queue the keys with their bucket.
    expect(helpers.match(/\.delete\(documentsTable\)/g)).toHaveLength(3);
    expect(helpers).toMatch(/purgeStudentDocumentsInTx/);
    expect(helpers).toMatch(/bucket: documentsTable\.bucket/);
  });
});
