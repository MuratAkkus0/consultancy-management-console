import type { NextFunction, Request, Response } from "express";
import createHttpError from "http-errors";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "../../db/db.js";
import { consultantProfilesTable } from "../../db/index.js";
import { isLegalPageKey } from "./site_content.constants.js";

export interface ContentAccess {
  canEditLegal: boolean;
}

// Reads the content permission from the database on every request (never
// from the session), so revoking it takes effect on the next call.
export const resolveContentAccess = async (
  userId: string,
  role: string,
): Promise<ContentAccess | null> => {
  if (role === "admin") {
    return { canEditLegal: true };
  }
  if (role !== "consultant") {
    return null;
  }
  const [profile] = await db
    .select({ canManageContent: consultantProfilesTable.canManageContent })
    .from(consultantProfilesTable)
    .where(
      and(
        eq(consultantProfilesTable.userId, userId),
        isNull(consultantProfilesTable.deletedAt),
      ),
    )
    .limit(1);

  return profile?.canManageContent ? { canEditLegal: false } : null;
};

// Admin, or a consultant whose profile has can_manage_content = true. Must run
// after requireAuth.
export const requireContentManager = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (!req.user) {
    throw createHttpError(401, "Unauthorized.");
  }
  const access = await resolveContentAccess(req.user.id, req.user.role ?? "");
  if (!access) {
    throw createHttpError(403, "Forbidden");
  }
  res.locals.contentAccess = access;
  next();
};

export const getContentAccess = (res: Response): ContentAccess =>
  res.locals.contentAccess as ContentAccess;

// Legal pages (impressum, datenschutz, agb) are admin-only.
export const assertCanAccessPage = (res: Response, pageKey: string) => {
  if (isLegalPageKey(pageKey) && !getContentAccess(res).canEditLegal) {
    throw createHttpError(403, "Only an admin can edit legal pages.");
  }
};
