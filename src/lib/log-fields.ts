// Pure helpers that reduce errors and third-party log context to fields that
// are safe to write (AKK-142). Kept apart from logger.ts so specs that mock the
// logger still get the real reduction.

// Transport errors (nodemailer, web-push, pg) can carry the recipient, the
// SMTP server's reply or a push endpoint in their message. Only the codes are
// logged (AKK-142).
export const errorCodes = (
  err: unknown,
): { errCode?: string | number; responseCode?: number } => {
  if (typeof err !== "object" || err === null) return {};
  const { code, responseCode, statusCode } = err as Record<string, unknown>;
  return {
    ...((typeof code === "string" || typeof code === "number") && {
      errCode: code,
    }),
    ...(typeof responseCode === "number"
      ? { responseCode }
      : typeof statusCode === "number" && { responseCode: statusCode }),
  };
};

type AuthLogLevel = "debug" | "info" | "warn" | "error";

// better-auth knows fewer levels than pino; trace and fatal fold into the
// nearest one it has.
export const toAuthLogLevel = (
  level: "fatal" | "error" | "warn" | "info" | "debug" | "trace",
): AuthLogLevel => {
  if (level === "trace") return "debug";
  if (level === "fatal") return "error";
  return level;
};

// Picks the code and HTTP status of the first error-like argument and drops
// everything else.
export const authLogFields = (
  args: unknown[],
): { code?: string; status?: number | string } => {
  for (const arg of args) {
    if (typeof arg !== "object" || arg === null) continue;
    const { code, status, statusCode, body } = arg as Record<string, unknown>;
    const bodyCode =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>).code
        : undefined;
    const resolvedCode = typeof code === "string" ? code : bodyCode;
    const resolvedStatus = status ?? statusCode;
    const fields = {
      ...(typeof resolvedCode === "string" && { code: resolvedCode }),
      ...((typeof resolvedStatus === "number" ||
        typeof resolvedStatus === "string") && { status: resolvedStatus }),
    };
    if (Object.keys(fields).length > 0) return fields;
  }
  return {};
};
