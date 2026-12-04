import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { requireRole } from "../../middleware/role.middleware.js";
import {
  validateBody,
  validateParams,
  validateQuery,
} from "../../middleware/validate.middleware.js";
import { uuidParamSchema } from "../../lib/validators.js";
import { registerRoute } from "../../lib/openapi.js";
import { invoicesController } from "./invoices.controller.js";
import {
  confirmFileRecoverySchema,
  createInvoiceSchema,
  editInvoiceSchema,
  invoiceQuerySchema,
  startFileRecoverySchema,
} from "./invoices.validators.js";

// All invoice operations are admin-only.
const router = Router();

const ADMIN_ERRORS = {
  401: { description: "Not authenticated" },
  403: { description: "Admin role required" },
} as const;

// Create an invoice (upload intent)
registerRoute({
  method: "post",
  path: "/api/v1/invoices",
  tags: ["Invoices"],
  summary: "Create an invoice and get an upload URL",
  description:
    "Declares an invoice (income or expense) and its PDF, and returns { invoice, upload: { url, fields } }. The client uploads with a multipart/form-data POST to upload.url: every entry of upload.fields as a form field, then the file as the last field named 'file'. S3 enforces the policy itself: files over 10 MB, empty files or a different Content-Type are rejected (400/403) and nothing is stored. There is no presigned PUT. Then the client confirms. invoiceNumber is required for income and optional for expense; blank values count as missing. Numbers are globally unique, including those of soft-deleted invoices; only an abandoned upload (pending, never confirmed, presigned URL expired) releases its number, and a new create with that number replaces it. A still-fresh pending upload with the same number returns 409 (in progress). currency defaults to EUR.",
  request: { body: createInvoiceSchema },
  responses: {
    201: {
      description:
        "{ invoice, upload: { url, fields } }",
    },
    400: { description: "Validation error (e.g. income without a number)" },
    409: { description: "Invoice number already exists" },
    ...ADMIN_ERRORS,
  },
});
router.post(
  "/",
  requireAuth,
  requireRole("admin"),
  validateBody(createInvoiceSchema),
  invoicesController.create,
);

// Confirm the upload went through
registerRoute({
  method: "post",
  path: "/api/v1/invoices/:id/confirm",
  tags: ["Invoices"],
  summary: "Confirm an invoice upload",
  description:
    "Marks the invoice as uploaded after verifying the object exists in storage and matches the declared size and type, is at most 10 MB and is server-side encrypted (a mismatch returns 422, removes the pending invoice and discards the upload). Idempotent.",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "The confirmed invoice" },
    404: { description: "Invoice not found" },
    409: { description: "The file has not been uploaded yet" },
    422: {
      description:
        "The stored file does not match the declared size/type; the pending invoice is removed and the upload must be started again",
    },
    ...ADMIN_ERRORS,
  },
});
router.post(
  "/:id/confirm",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  invoicesController.confirm,
);

// List invoices
registerRoute({
  method: "get",
  path: "/api/v1/invoices",
  tags: ["Invoices"],
  summary: "List invoices",
  description:
    "Paginated, newest invoiceDate first; only uploaded, non-deleted invoices. Optional filters: year, month (only together with year) and type. The year/month window is the calendar period in Europe/Berlin time. `summary` holds income and expense totals of the whole filtered set (not just the page), one entry per currency.",
  request: { query: invoiceQuerySchema },
  responses: {
    200: {
      description:
        "{ data, pagination: { page, limit, total }, summary: [{ currency, incomeTotal, expenseTotal }] }",
    },
    400: { description: "Validation error (e.g. month without year)" },
    ...ADMIN_ERRORS,
  },
});
router.get(
  "/",
  requireAuth,
  requireRole("admin"),
  validateQuery(invoiceQuerySchema),
  invoicesController.list,
);

// Get an invoice by id
registerRoute({
  method: "get",
  path: "/api/v1/invoices/:id",
  tags: ["Invoices"],
  summary: "Get an invoice by id",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "Invoice" },
    404: { description: "Invoice not found" },
    ...ADMIN_ERRORS,
  },
});
router.get(
  "/:id",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  invoicesController.getById,
);

// Short-lived download URL
registerRoute({
  method: "get",
  path: "/api/v1/invoices/:id/download-url",
  tags: ["Invoices"],
  summary: "Get a download URL for an invoice PDF",
  description:
    "Returns a short-lived presigned URL. Only uploaded invoices are downloadable.",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "{ url } - expires in a few minutes" },
    404: { description: "Invoice not found or not uploaded" },
    409: {
      description:
        "The stored file changed after it was confirmed; the download is refused and the file must be uploaded again",
    },
    ...ADMIN_ERRORS,
  },
});
router.get(
  "/:id/download-url",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  invoicesController.getDownloadUrl,
);

// Recover a damaged or missing invoice file (AKK-302)
registerRoute({
  method: "post",
  path: "/api/v1/invoices/:id/file",
  tags: ["Invoices"],
  summary: "Start recovering a damaged or missing invoice file",
  description:
    "Only for a confirmed invoice whose stored PDF is damaged (its bytes no longer match the confirmed upload; the download answers 409) or missing. Returns { recoveryId, upload: { url, fields } }: a presigned POST for a NEW server-generated key, used exactly like the one from create (max 10 MB, application/pdf). Then call POST /api/v1/invoices/{id}/file/confirm with the recoveryId. Until confirmed, the invoice is unchanged. The old object is never overwritten or deleted, and every recovery is recorded in an audit trail.",
  request: { params: uuidParamSchema, body: startFileRecoverySchema },
  responses: {
    201: { description: "{ recoveryId, upload: { url, fields } }" },
    400: { description: "Validation error (type, size, name)" },
    404: { description: "Invoice not found (or soft-deleted)" },
    409: {
      description:
        "The file is intact and cannot be replaced, or the invoice upload was never confirmed",
    },
    ...ADMIN_ERRORS,
  },
});
router.post(
  "/:id/file",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  validateBody(startFileRecoverySchema),
  invoicesController.startFileRecovery,
);

registerRoute({
  method: "post",
  path: "/api/v1/invoices/:id/file/confirm",
  tags: ["Invoices"],
  summary: "Confirm an invoice file recovery",
  description:
    "Verifies the new object exactly like the normal confirm (exists, declared size and type, at most 10 MB, server-side encrypted) and then switches the invoice to it. Id, number, amounts and dates do not change. A failed verification changes nothing: the invoice keeps its old file and the recovery stays pending. Returns the updated invoice.",
  request: { params: uuidParamSchema, body: confirmFileRecoverySchema },
  responses: {
    200: { description: "The invoice, now pointing at the recovered file" },
    400: { description: "Validation error (recoveryId)" },
    404: {
      description:
        "Invoice not found, or no recovery with this id for this invoice",
    },
    409: {
      description:
        "The file has not been uploaded yet, the recovery is already confirmed, or another recovery changed the invoice file meanwhile (retry)",
    },
    422: {
      description:
        "The uploaded file does not match the declared size/type; nothing was changed",
    },
    ...ADMIN_ERRORS,
  },
});
router.post(
  "/:id/file/confirm",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  validateBody(confirmFileRecoverySchema),
  invoicesController.confirmFileRecovery,
);

// Edit invoice metadata
registerRoute({
  method: "patch",
  path: "/api/v1/invoices/:id",
  tags: ["Invoices"],
  summary: "Edit an invoice",
  description:
    "Partial update of the metadata. The PDF cannot be replaced through PATCH: a damaged (download answers 409) or missing (404) file is restored with the file recovery flow, POST /api/v1/invoices/{id}/file then POST /api/v1/invoices/{id}/file/confirm. An income invoice must keep an invoice number (checked on the merged result). invoiceNumber may be set to null/blank for an expense.",
  request: { params: uuidParamSchema, body: editInvoiceSchema },
  responses: {
    200: { description: "Invoice updated" },
    400: { description: "Validation error (e.g. income without a number)" },
    404: { description: "Invoice not found" },
    409: { description: "Invoice number already exists" },
    ...ADMIN_ERRORS,
  },
});
router.patch(
  "/:id",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  validateBody(editInvoiceSchema),
  invoicesController.editById,
);

// Soft-delete an invoice
registerRoute({
  method: "delete",
  path: "/api/v1/invoices/:id",
  tags: ["Invoices"],
  summary: "Soft-delete an invoice",
  description:
    "Hides the record; the S3 object is kept. The invoice number stays reserved (it cannot be reused by a new invoice), by design.",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "Invoice soft-deleted" },
    404: { description: "Invoice not found" },
    ...ADMIN_ERRORS,
  },
});
router.delete(
  "/:id",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  invoicesController.softDeleteById,
);

export default router;
