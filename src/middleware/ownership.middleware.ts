import type { Request, Response, NextFunction } from "express";
import createHttpError from "http-errors";

export const requireSelfOrAdmin = (
  req: Request,
  _res: Response,
  next: NextFunction,
) => {
  // Without a user, undefined === undefined must not count as "self".
  const isSelf = req.user !== undefined && req.params.id === req.user.id;
  const isAdmin = req.user?.role === "admin";

  if (!isSelf && !isAdmin) {
    throw createHttpError(403, "Forbidden.");
  }

  next();
};
