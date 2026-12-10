import type { Request, Response, NextFunction } from "express";
import { APIError } from "better-auth";
import createHttpError from "http-errors";

const statusOf = (err: unknown): number => {
  if (createHttpError.isHttpError(err)) return err.status;
  // better-auth runs with onAPIError.throw, so a wrong password or an inactive
  // account arrives here as an APIError carrying the status it meant to send.
  if (err instanceof APIError && err.statusCode >= 400 && err.statusCode < 600) {
    return err.statusCode;
  }
  return 500;
};

export const errorHandler = (
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) => {
  const status = statusOf(err);

  if (status >= 500) {
    // pino-http writes this, stack included, on the request's completion line.
    // A 4xx is left off, so its completion line stays at warn level.
    res.err = err instanceof Error ? err : new Error(String(err));
  }

  if (res.headersSent) return;

  if (createHttpError.isHttpError(err) && err.expose) {
    // A validation error also carries `errors` (one entry per invalid field,
    // `{ field, code, message }`) and `message`, so a form can show each
    // message next to its field; `issues` stays for existing clients.
    const issues: unknown = err.issues;
    const errors: unknown = err.errors;
    // A machine-readable code, only where a service set one (e.g.
    // STORAGE_UNAVAILABLE on a 503).
    const code: unknown = (err as { code?: unknown }).code;
    return res.status(status).json({
      error: err.message,
      ...(typeof code === "string" ? { code } : {}),
      ...(Array.isArray(errors) ? { message: err.message, errors } : {}),
      ...(issues ? { issues } : {}),
    });
  }

  if (err instanceof APIError && status < 500) {
    // Only the client-facing message and code from better-auth's body; never
    // the stack or a cause. `message` and `code` keep the shape the
    // better-auth client reads, `error` matches the rest of this API.
    const message =
      typeof err.body?.message === "string" ? err.body.message : err.message;
    const code = typeof err.body?.code === "string" ? err.body.code : undefined;
    return res.status(status).json({
      error: message,
      message,
      ...(code ? { code } : {}),
    });
  }

  // The id is what a user can report back to find this exact failure in the log.
  res.status(status).json({ error: "Internal server error", requestId: req.id });
};
