import { Router } from "express";
import { requireAuth, requireRole } from "../../middleware/index.js";
import { registerRoute } from "../../lib/openapi.js";
import { storageStatusController } from "./storage_status.controller.js";

const router = Router();

registerRoute({
  method: "get",
  path: "/api/v1/admin/storage-status",
  tags: ["Admin"],
  summary: "Document storage state",
  description:
    "ok, degraded or revoked, a generic reason code, the time of the last change and how many deletions wait for storage. Contains no bucket, ARN or account id.",
  responses: {
    200: { description: "Storage state" },
    401: { description: "Not authenticated" },
    403: { description: "Admin role required" },
  },
});
router.get("/", requireAuth, requireRole("admin"), storageStatusController.get);

export default router;
