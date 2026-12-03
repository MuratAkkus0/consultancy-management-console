// Create-upload response shape (AKK-138/2). The presigned POST is signed
// locally with the placeholder credentials from env; S3 is never reached and
// the database is a small stand-in for the drizzle calls create makes.
import { describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../db/index.js";

const MAX = 10 * 1024 * 1024; // 10485760

vi.mock("../../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  return {
    ...actual,
    db: {
      query: {
        documentTypesTable: {
          findFirst: () => Promise.resolve({ id: "t1", code: "passport" }),
        },
      },
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          returning: () =>
            Promise.resolve([
              {
                id: "d1",
                status: "pending",
                reviewStatus: "pending",
                createdAt: new Date(0),
                updatedAt: new Date(0),
                deletedAt: null,
                ...values,
              },
            ]),
        }),
      }),
    },
  };
});

vi.mock("./documents.notifications.js", () => ({
  notifyDocumentUploaded: vi.fn(),
  notifyDocumentReviewed: vi.fn(),
}));

const { documentsService } = await import("./documents.service.js");

describe("documentsService.createForStudent", () => {
  it("returns only the presigned POST, without the deprecated PUT", async () => {
    const result = await documentsService.createForStudent("s1", {
      documentName: "passport.pdf",
      documentTypeId: "t1",
      mimeType: "application/pdf",
      sizeBytes: 2048,
    });

    expect(result.document).not.toHaveProperty("documentKey");
    expect(result.upload.url).toEqual(expect.any(String));
    expect(result.upload.fields.key).toMatch(
      /^private\/students\/s1\/documents\/passport-.+\.pdf$/,
    );
    const policy = JSON.parse(
      Buffer.from(result.upload.fields.Policy!, "base64").toString("utf8"),
    ) as { conditions: unknown[] };
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ["content-length-range", 1, MAX],
        ["eq", "$Content-Type", "application/pdf"],
        ["eq", "$x-amz-server-side-encryption", "AES256"],
      ]),
    );

    expect(Object.keys(result).sort()).toEqual(["document", "upload"]);
    expect(result).not.toHaveProperty("uploadUrl");
    expect(result).not.toHaveProperty("uploadHeaders");
  });
});
