import type { RequestHandler } from "express";
import createHttpError from "http-errors";
import { env } from "../config/env.js";

// AUTH_SIGNUP_ENABLED=false (demo installation): public self-service sign-up
// is closed. better-auth's own `disableSignUp` option is not used because it
// also blocks the server-side auth.api.signUpEmail call an admin's "create
// consultant" relies on. Instead every /api/auth path that looks like a
// sign-up is refused before it reaches better-auth. Unset or "true" = no-op.
const isSignUpPath = (path: string): boolean => {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // keep the raw path: a malformed escape still must not slip through
  }
  return /sign[-_]?up/i.test(decoded);
};

export const blockSignUpWhenDisabled: RequestHandler = (req, _res, next) => {
  if (env.AUTH_SIGNUP_ENABLED === false && isSignUpPath(req.path)) {
    return next(createHttpError(403, "Registration is disabled."));
  }
  next();
};
