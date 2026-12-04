import createHttpError from "http-errors";
import type { z } from "zod";

// One invalid field, in a shape a form can show next to the input it belongs
// to. `field` is the zod path joined with dots ("user.firstName",
// "educations.0.school"); an empty string means the error is about the whole
// request (for example a `.refine` on the object).
export interface FieldError {
  field: string;
  code: string;
  message: string;
}

export type ValidationLocation = "body" | "query" | "params";

type RawIssue = z.core.$ZodRawIssue;

const isBlank = (input: unknown) =>
  input === undefined ||
  input === null ||
  (typeof input === "string" && input.trim() === "");

const plural = (n: number | bigint, one: string, many: string) =>
  `${n} ${Number(n) === 1 ? one : many}`;

const FORMAT_MESSAGES: Record<string, string> = {
  email: "Enter a valid email address.",
  url: "Enter a valid URL, for example https://example.com.",
  uuid: "Select a valid option.",
  guid: "Select a valid option.",
  date: "Enter a valid date (YYYY-MM-DD).",
  datetime: "Enter a valid date and time.",
  time: "Enter a valid time (HH:MM).",
  e164: "Enter a valid phone number in international format, for example +491701234567.",
};

// Human-readable messages for zod's built-in checks. Passed to `safeParse` as
// the per-parse error map, so a message written on the schema itself (for
// example a `.refine(..., { message })`) still wins. Returning `undefined`
// falls back to zod's own message.
export const humanErrorMap = (issue: RawIssue): string | undefined => {
  switch (issue.code) {
    case "invalid_type":
      if (isBlank(issue.input)) return "This field is required.";
      if (issue.expected === "number" || issue.expected === "int")
        return "Must be a number.";
      if (issue.expected === "boolean") return "Must be yes or no.";
      if (issue.expected === "array") return "Must be a list.";
      if (issue.expected === "date") return "Enter a valid date.";
      return `Must be a ${issue.expected}.`;

    case "too_small": {
      const min = issue.minimum;
      if (issue.origin === "string") {
        if (Number(min) <= 1 || isBlank(issue.input))
          return "This field is required.";
        return `Must be at least ${plural(min, "character", "characters")}.`;
      }
      if (issue.origin === "array" || issue.origin === "set")
        return `Select at least ${plural(min, "item", "items")}.`;
      if (issue.origin === "file") return "The file is empty.";
      return issue.inclusive === false
        ? `Must be greater than ${min}.`
        : `Must be at least ${min}.`;
    }

    case "too_big": {
      const max = issue.maximum;
      if (issue.origin === "string")
        return `Must be at most ${plural(max, "character", "characters")}.`;
      if (issue.origin === "array" || issue.origin === "set")
        return `Select at most ${plural(max, "item", "items")}.`;
      return issue.inclusive === false
        ? `Must be less than ${max}.`
        : `Must be at most ${max}.`;
    }

    case "invalid_format":
      if (isBlank(issue.input)) return "This field is required.";
      return FORMAT_MESSAGES[issue.format] ?? "Has an invalid format.";

    case "invalid_value":
      if (isBlank(issue.input)) return "This field is required.";
      return issue.values.length > 1 && issue.values.length <= 10
        ? `Must be one of: ${issue.values.map(String).join(", ")}.`
        : "Select a valid option.";

    case "unrecognized_keys":
      return `Unknown ${issue.keys.length === 1 ? "field" : "fields"}: ${issue.keys.join(", ")}.`;

    case "not_multiple_of":
      return `Must be a multiple of ${issue.divisor}.`;

    case "invalid_union":
      if (isBlank(issue.input)) return "This field is required.";
      return "Has an invalid value.";

    default:
      return undefined;
  }
};

export const toFieldErrors = (
  issues: readonly z.core.$ZodIssue[],
): FieldError[] =>
  issues.map((issue) => ({
    field: issue.path.map(String).join("."),
    code: issue.code,
    message: issue.message,
  }));

const LOCATION_NOUN: Record<ValidationLocation, string> = {
  body: "fields",
  query: "query parameters",
  params: "URL parameters",
};

// A readable one-line summary for clients that only show `error`, e.g.
// "courseName: This field is required." or a short list for several fields.
export const summarizeFieldErrors = (
  errors: readonly FieldError[],
  location: ValidationLocation = "body",
): string => {
  const line = (e: FieldError) =>
    e.field ? `${e.field}: ${e.message}` : e.message;
  if (errors.length === 0) return "The request is invalid.";
  if (errors.length === 1) return line(errors[0]!);
  return `Please correct the following ${LOCATION_NOUN[location]}: ${errors
    .slice(0, 5)
    .map(line)
    .join(" ")}${errors.length > 5 ? ` (+${errors.length - 5} more)` : ""}`;
};

// The 400 every validate* middleware throws. The error handler serialises it
// as `{ error, message, errors, issues }`: `errors` is the per-field list
// forms read, `issues` keeps the raw zod issues for existing clients.
export const validationHttpError = (
  error: z.ZodError,
  location: ValidationLocation = "body",
) => {
  const errors = toFieldErrors(error.issues);
  return createHttpError(400, summarizeFieldErrors(errors, location), {
    errors,
    issues: error.issues,
  });
};
