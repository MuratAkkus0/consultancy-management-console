import { Router } from "express";
import {
  requireAuth,
  requireRole,
  validateBody,
} from "../../middleware/index.js";
import { registerRoute } from "../../lib/openapi.js";
import { retentionController } from "./retention.controller.js";
import { updateRetentionSettingsSchema } from "./retention.validators.js";

const router = Router();

const ADMIN_ERRORS = {
  401: { description: "Not authenticated" },
  403: { description: "Admin role required" },
} as const;

registerRoute({
  method: "get",
  path: "/api/v1/admin/retention/settings",
  tags: ["Retention"],
  summary: "Retention settings of this installation",
  responses: { 200: { description: "The settings" }, ...ADMIN_ERRORS },
});
router.get(
  "/settings",
  requireAuth,
  requireRole("admin"),
  retentionController.getSettings,
);

registerRoute({
  method: "put",
  path: "/api/v1/admin/retention/settings",
  tags: ["Retention"],
  summary: "Change the retention settings",
  description:
    "documentsAfterCaseClosedDays 30-730, accountDataAfterCaseClosedDays 30-3650, inactivityMonths 6-120. A value of null switches that purge off and needs confirmDisable=true. Every change is logged.",
  request: { body: updateRetentionSettingsSchema },
  responses: {
    200: { description: "The new settings" },
    400: { description: "Invalid value" },
    409: { description: "Disabling without confirmDisable" },
    ...ADMIN_ERRORS,
  },
});
router.put(
  "/settings",
  requireAuth,
  requireRole("admin"),
  validateBody(updateRetentionSettingsSchema),
  retentionController.updateSettings,
);

registerRoute({
  method: "get",
  path: "/api/v1/admin/retention/upcoming",
  tags: ["Retention"],
  summary: "Students whose data is purged in the next 14 days",
  responses: { 200: { description: "{ data: [...] }" }, ...ADMIN_ERRORS },
});
router.get(
  "/upcoming",
  requireAuth,
  requireRole("admin"),
  retentionController.upcoming,
);

registerRoute({
  method: "get",
  path: "/api/v1/admin/retention/status",
  tags: ["Retention"],
  summary: "Settings and the latest purge runs (counts only)",
  description:
    "The first 7 days on an installation are a dry-run; its report is the first entry.",
  responses: { 200: { description: "{ settings, runs }" }, ...ADMIN_ERRORS },
});
router.get(
  "/status",
  requireAuth,
  requireRole("admin"),
  retentionController.status,
);

export default router;
