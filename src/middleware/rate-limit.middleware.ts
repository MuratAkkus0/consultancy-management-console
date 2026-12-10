import rateLimit from "express-rate-limit";
import { config } from "../config/config.js";

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const TOO_MANY = { error: "Too many attempts, try again later." };

// Each call gets its own in-memory store, so endpoints limited by separate
// instances keep separate per-IP budgets.
const createLimiter = (limit: number, windowMs = FIFTEEN_MINUTES) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: TOO_MANY,
  });

// Shared budget for credential entry: sign-in, sign-up, request-password-reset.
export const authLimiter = createLimiter(10);

// Ceiling for every Better Auth endpoint, including session reads.
export const authGeneralLimiter = createLimiter(100);

// Endpoints that change credentials or send mail get their own tight budget,
// one limiter per endpoint, on top of the general auth ceiling.
export const SENSITIVE_AUTH_PATHS = [
  "/api/auth/reset-password",
  "/api/auth/change-password",
  "/api/auth/send-verification-email",
  "/api/auth/verify-email",
] as const;

export const sensitiveAuthLimiters = SENSITIVE_AUTH_PATHS.map(
  (path) => [path, createLimiter(10)] as const,
);

export const apiLimiter = createLimiter(
  config.rateLimit.max,
  config.rateLimit.windowMs,
);

// Per signed-in user instead of per IP (needs requireAuth before it): the
// passport-number reveal budget follows the person, not the office network.
export const createActorLimiter = (limit: number, windowMs: number) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: TOO_MANY,
    keyGenerator: (req) =>
      (req.user as { id: string } | undefined)?.id ?? "anonymous",
    validate: { keyGeneratorIpFallback: false },
  });

export const passportRevealLimiter = createActorLimiter(
  config.passportEncryption.revealLimitPerHour,
  60 * 60 * 1000,
);
