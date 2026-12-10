import type { NextFunction, Request, Response } from "express";
import { storageStatusService } from "./storage_status.service.js";

export const storageStatusController = {
  get: async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await storageStatusService.get());
    } catch (err) {
      next(err);
    }
  },
};
