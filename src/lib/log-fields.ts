import { stdSerializers } from "pino";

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

// drizzle's DrizzleQueryError message and stack read
// "Failed query: <sql>\nparams: <values>"; the values are personal data.
// Everything from "params:" up to the stack frames (or the end) is dropped.
const PARAMS_PATTERN = /\nparams: [\s\S]*?(?=\n\s+at |\ncaused by: |$)/g;

const scrubParams = (text: unknown): string | undefined =>
  typeof text === "string"
    ? text.replace(PARAMS_PATTERN, "\nparams: [redacted]")
    : undefined;

const pickCode = (value: unknown): string | number | undefined =>
  typeof value === "string" || typeof value === "number" ? value : undefined;

// Error serializer for every logger (AKK-142, QA B1). The standard serializer
// copies all enumerable fields, which for a DrizzleQueryError includes
// `params` and for a pg error `detail` ("Key (email)=(...) already exists").
// Only a known-safe set of fields is kept; the cause contributes its code.
// pino-http wraps custom serializers, so this also receives the output of the
// standard serializer (a plain object with `type`) and reduces it the same way.
export const serializeError = (err: unknown): unknown => {
  const alreadySerialized =
    typeof err === "object" &&
    err !== null &&
    !(err instanceof Error) &&
    typeof (err as Record<string, unknown>).type === "string";
  if (!(err instanceof Error) && !alreadySerialized) return err;
  const serialized = (
    err instanceof Error ? stdSerializers.err(err) : err
  ) as Record<string, unknown>;
  const { code, status, statusCode, query } = serialized;
  const cause = (err instanceof Error ? err.cause : undefined) as
    Record<string, unknown> | undefined;
  const causeCode =
    typeof cause === "object" && cause !== null
      ? pickCode(cause.code)
      : undefined;
  return {
    type: serialized.type,
    message: scrubParams(serialized.message),
    stack: scrubParams(serialized.stack),
    ...(pickCode(code) !== undefined && { code }),
    ...(pickCode(status) !== undefined && { status }),
    ...(pickCode(statusCode) !== undefined && { statusCode }),
    ...(typeof query === "string" && { query }),
    ...(causeCode !== undefined && { causeCode }),
  };
};
