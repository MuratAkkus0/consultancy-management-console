// AKK-810: new documents carry the active bucket; nothing is written while the
// firm's storage is revoked.
import { beforeEach, describe, expect, it, vi } from "vitest";
import createHttpError from "http-errors";
import type * as DbModule from "../../db/index.js";

const inserted = vi.hoisted(() => [] as Record<string, unknown>[]);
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
        values: (values: Record<string, unknown>) => {
          inserted.push(values);
          return {
            returning: () =>
              Promise.resolve([
                { id: "d1", status: "pending", createdAt: new Date(0), ...values },
              ]),
          };
        },
      }),
    },
  };
});
vi.mock("./documents.notifications.js", () => ({
  notifyDocumentUploaded: vi.fn(),
  notifyDocumentReviewed: vi.fn(),
}));

const storageMock = vi.hoisted(() => ({
  documentsBucket: vi.fn<() => string | null>(),
  assertAvailable: vi.fn(),
  getUploadUrl: vi.fn(),
}));
vi.mock("../../lib/storage.js", () => ({
  storage: storageMock,
  URL_TTL_SECONDS: 120,
}));

const { documentsService } = await import("./documents.service.js");
const dto = {
  documentName: "passport.pdf",
  documentTypeId: "t1",
  mimeType: "application/pdf" as const,
  sizeBytes: 2048,
};

beforeEach(() => {
  inserted.length = 0;
  vi.clearAllMocks();
  storageMock.getUploadUrl.mockResolvedValue({ upload: { url: "u", fields: {} } });
});

describe("documentsService.createForStudent with a firm bucket", () => {
  it("stores the firm bucket on the row, keeps it out of the response and signs against it", async () => {
    storageMock.documentsBucket.mockReturnValue("firm-bucket");

    const result = await documentsService.createForStudent("s1", dto);

    expect(inserted[0]).toMatchObject({ bucket: "firm-bucket" });
    expect(result.document).not.toHaveProperty("bucket");
    expect(storageMock.getUploadUrl).toHaveBeenCalledWith(
      expect.stringMatching(/^private\/students\/s1\/documents\//),
      "application/pdf",
      expect.any(Number),
      "firm-bucket",
    );
  });

  it("leaves the bucket null in own mode", async () => {
    storageMock.documentsBucket.mockReturnValue(null);

    await documentsService.createForStudent("s1", dto);

    expect(inserted[0]).toMatchObject({ bucket: null });
  });

  it("answers 503 before inserting a row while the storage is revoked", async () => {
    storageMock.documentsBucket.mockReturnValue("firm-bucket");
    storageMock.assertAvailable.mockImplementation(() => {
      throw createHttpError(503, "x", { code: "STORAGE_UNAVAILABLE" });
    });

    await expect(documentsService.createForStudent("s1", dto)).rejects.toMatchObject({
      status: 503,
    });
    expect(inserted).toHaveLength(0);
    expect(storageMock.getUploadUrl).not.toHaveBeenCalled();
  });
});
