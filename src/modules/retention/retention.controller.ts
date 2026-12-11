import type { NextFunction, Request, Response } from "express";
import type { User } from "../../db/types.js";
import {
  getSettings,
  listRecentRuns,
  listUpcoming,
  updateSettings,
} from "./retention.service.js";
import type { z } from "zod";
import type { updateRetentionSettingsSchema } from "./retention.validators.js";

type SettingsBody = z.infer<typeof updateRetentionSettingsSchema>;

export const retentionController = {
  getSettings: async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json(await getSettings());
    } catch (err) {
      next(err);
    }
  },

  updateSettings: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { confirmDisable, ...patch } = req.body as SettingsBody;
      const actor = req.user as User;
      res.json(await updateSettings(actor.id, patch, confirmDisable === true));
    } catch (err) {
      next(err);
    }
  },

  upcoming: async (_req: Request, res: Response, next: NextFunction) => {
    try {
      res.json({ data: await listUpcoming() });
    } catch (err) {
      next(err);
    }
  },

  status: async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const [settings, runs] = await Promise.all([
        getSettings(),
        listRecentRuns(),
      ]);
      res.json({ settings, runs });
    } catch (err) {
      next(err);
    }
  },
};
