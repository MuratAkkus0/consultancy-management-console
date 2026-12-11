import { Router } from "express";
import {
  requireAuth,
  requireRole,
  validateBody,
  validateParams,
  validateQuery,
} from "../../middleware/index.js";
import { passportRevealLimiter } from "../../middleware/rate-limit.middleware.js";
import { paginationSchema, uuidParamSchema } from "../../lib/validators.js";
import { registerRoute } from "../../lib/openapi.js";
import { retentionHoldSchema } from "../retention/retention.validators.js";
import { studentsController } from "./students.controller.js";

const router = Router();

const ADMIN_ERRORS = {
  401: { description: "Not authenticated" },
  403: { description: "Admin role required" },
} as const;

const NOT_FOUND = { description: "Student not found" };

registerRoute({
  method: "get",
  path: "/api/v1/students",
  tags: ["Students"],
  summary: "List students",
  request: { query: paginationSchema },
  responses: {
    200: { description: "Paginated list of students" },
    401: { description: "Not authenticated" },
    403: { description: "Insufficient role" },
  },
});
router.get(
  "/",
  requireAuth,
  requireRole("admin"),
  validateQuery(paginationSchema),
  studentsController.list,
);

registerRoute({
  method: "get",
  path: "/api/v1/students/:id",
  tags: ["Students"],
  summary: "Get a student by id",
  description:
    "An admin gets any student; a consultant only gets a student actively assigned to them (anything else is a 404).",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "The student" },
    401: { description: "Not authenticated" },
    403: { description: "Admin or consultant role required" },
    404: { description: "Student not found" },
  },
});
router.get(
  "/:id",
  requireAuth,
  requireRole("admin", "consultant"),
  validateParams(uuidParamSchema),
  studentsController.getById,
);

registerRoute({
  method: "get",
  path: "/api/v1/students/:id/passport-number",
  tags: ["Students"],
  summary: "Reveal a student's full passport number",
  description:
    "Only the student themself and the consultant actively assigned to them. Every call writes an audit row (who, whose, when, request id; never the number), is limited per user and hour, and is sent with Cache-Control: no-store. Admins get 403. All other endpoints return only passportNumberLast4 and passportNumberSet.",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "{ passportNumber: string | null }" },
    401: { description: "Not authenticated" },
    403: { description: "Student or consultant role required" },
    404: { description: "Not your student / not found" },
    429: { description: "Too many reveals" },
  },
});
router.get(
  "/:id/passport-number",
  requireAuth,
  requireRole("student", "consultant"),
  passportRevealLimiter,
  validateParams(uuidParamSchema),
  studentsController.revealPassportNumber,
);

// Soft-delete a student by id (default delete)
registerRoute({
  method: "delete",
  path: "/api/v1/students/:id",
  tags: ["Students"],
  summary: "Soft-delete a student by id",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "Student soft-deleted" },
    404: NOT_FOUND,
    401: { description: "Not authenticated" },
    403: { description: "Admin required" },
  },
});
router.delete(
  "/:id",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  studentsController.softDeleteById,
);

// Permanently (hard) delete a student by id
registerRoute({
  method: "delete",
  path: "/api/v1/students/:id/permanent",
  tags: ["Students"],
  summary: "Permanently delete a student by id",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "Student permanently deleted" },
    404: NOT_FOUND,
    ...ADMIN_ERRORS,
  },
});
router.delete(
  "/:id/permanent",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  studentsController.hardDeleteById,
);

// Deactivate a student (status -> inactive)
registerRoute({
  method: "post",
  path: "/api/v1/students/:id/deactivate",
  tags: ["Students"],
  summary: "Deactivate a student",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "Student deactivated" },
    404: NOT_FOUND,
    ...ADMIN_ERRORS,
  },
});
router.post(
  "/:id/deactivate",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  studentsController.inactivateById,
);

// Activate a student (status -> active)
registerRoute({
  method: "post",
  path: "/api/v1/students/:id/activate",
  tags: ["Students"],
  summary: "Activate a student",
  request: { params: uuidParamSchema },
  responses: {
    200: { description: "Student activated" },
    404: NOT_FOUND,
    ...ADMIN_ERRORS,
  },
});
router.post(
  "/:id/activate",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  studentsController.activateById,
);

registerRoute({
  method: "post",
  path: "/api/v1/students/:id/close-case",
  tags: ["Students"],
  summary: "Close a student's case",
  description:
    "Starts the retention clock: documents and account data are purged automatically after the periods in the retention settings. Admin, or the actively assigned consultant. Idempotent.",
  request: { params: uuidParamSchema },
  responses: {
    200: {
      description:
        "{ studentId, caseClosedAt, caseClosedBy, retentionHoldUntil, documentsPurgedAt }",
    },
    401: { description: "Not authenticated" },
    403: { description: "Admin or consultant role required" },
    404: NOT_FOUND,
    409: { description: "Documents already purged" },
  },
});
router.post(
  "/:id/close-case",
  requireAuth,
  requireRole("admin", "consultant"),
  validateParams(uuidParamSchema),
  studentsController.closeCase,
);

registerRoute({
  method: "post",
  path: "/api/v1/students/:id/reopen-case",
  tags: ["Students"],
  summary: "Reopen a student's case",
  description:
    "Cancels the pending purge. Possible until the documents were purged (409 after). Admin, or the actively assigned consultant.",
  request: { params: uuidParamSchema },
  responses: {
    200: {
      description:
        "{ studentId, caseClosedAt, caseClosedBy, retentionHoldUntil, documentsPurgedAt }",
    },
    401: { description: "Not authenticated" },
    403: { description: "Admin or consultant role required" },
    404: NOT_FOUND,
    409: { description: "Documents already purged" },
  },
});
router.post(
  "/:id/reopen-case",
  requireAuth,
  requireRole("admin", "consultant"),
  validateParams(uuidParamSchema),
  studentsController.reopenCase,
);

registerRoute({
  method: "post",
  path: "/api/v1/students/:id/keep-open",
  tags: ["Students"],
  summary: "Keep a student's case open",
  description:
    "Answer to the inactivity notice: counts as activity and stops the 30-day auto-close.",
  request: { params: uuidParamSchema },
  responses: {
    200: {
      description:
        "{ studentId, caseClosedAt, caseClosedBy, retentionHoldUntil, documentsPurgedAt }",
    },
    401: { description: "Not authenticated" },
    403: { description: "Admin or consultant role required" },
    404: NOT_FOUND,
    409: { description: "Documents already purged" },
  },
});
router.post(
  "/:id/keep-open",
  requireAuth,
  requireRole("admin", "consultant"),
  validateParams(uuidParamSchema),
  studentsController.keepCaseOpen,
);

registerRoute({
  method: "put",
  path: "/api/v1/students/:id/retention-hold",
  tags: ["Students"],
  summary: "Set or lift a legal hold on a student's purge",
  description:
    "No purge happens before `until`, whatever the retention settings say. until=null lifts the hold. Admin only.",
  request: { params: uuidParamSchema, body: retentionHoldSchema },
  responses: {
    200: { description: "The case state" },
    404: NOT_FOUND,
    ...ADMIN_ERRORS,
  },
});
router.put(
  "/:id/retention-hold",
  requireAuth,
  requireRole("admin"),
  validateParams(uuidParamSchema),
  validateBody(retentionHoldSchema),
  studentsController.setRetentionHold,
);

export default router;
