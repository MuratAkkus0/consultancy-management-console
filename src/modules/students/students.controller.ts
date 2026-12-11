import type { NextFunction, Request, Response } from "express";
import createHttpError from "http-errors";
import { studentsService } from "./students.service.js";
import type { PaginationParams, UuidParam } from "../../lib/validators.js";
import type { User } from "../../db/types.js";
import { logger } from "../../lib/logger.js";

const caseAction =
  (run: (actor: User, id: string) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      res.json(await run(req.user as User, id));
    } catch (err) {
      next(err);
    }
  };

export const studentsController = {
  closeCase: caseAction(studentsService.closeCase),
  reopenCase: caseAction(studentsService.reopenCase),
  keepCaseOpen: caseAction(studentsService.keepCaseOpen),
  setRetentionHold: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const { until } = req.body as { until: string | null };
      res.json(
        await studentsService.setRetentionHold(
          req.user as User,
          id,
          until ? new Date(until) : null,
        ),
      );
    } catch (err) {
      next(err);
    }
  },

  list: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { page, limit } = req.query as unknown as PaginationParams;
      const { data, total } = await studentsService.list(page, limit);
      res.json({ data, pagination: { page, limit, total } });
    } catch (err) {
      next(err);
    }
  },

  getById: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const user = req.user as User;

      let student;
      if (user.role === "admin") {
        student = await studentsService.getById(id);
      } else if (user.role === "consultant") {
        student = await studentsService.getByIdForConsultant(user.id, id);
      }

      if (!student) {
        throw createHttpError(404, "Student not found.");
      }
      res.json(student);
    } catch (err) {
      next(err);
    }
  },
  // Audit row + log line: who looked, at whom, when. Never the number itself.
  revealPassportNumber: async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const actor = req.user as User;
      const requestId = typeof req.id === "string" ? req.id : undefined;
      const passportNumber = await studentsService.revealPassportNumber(
        actor,
        id,
      );
      if (passportNumber === undefined) {
        throw createHttpError(404, "Student not found.");
      }
      await studentsService.recordPassportReveal(actor, id, requestId);
      logger.info(
        {
          audit: "passport_number_revealed",
          requestId: requestId,
          actorId: actor.id,
          actorRole: actor.role,
          studentId: id,
          at: new Date().toISOString(),
        },
        "passport number revealed",
      );
      res.set("Cache-Control", "no-store");
      res.json({ passportNumber });
    } catch (err) {
      next(err);
    }
  },
  softDeleteById: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const result = await studentsService.softDeleteById(id);
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
  hardDeleteById: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const result = await studentsService.hardDeleteById(id);
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
  inactivateById: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const result = await studentsService.inactivateById(id);
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
  activateById: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params as unknown as UuidParam;
      const result = await studentsService.activateById(id);
      res.json(result);
    } catch (error) {
      next(error);
    }
  },
};
