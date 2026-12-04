import createHttpError from "http-errors";
import type { z } from "zod";

// What went wrong, as a stable key a client can translate. `params` carries
// the numbers or values the message needs (e.g. `{ min: 8 }` for too_short).
export type ValidationRule =
  | "required"
  | "too_short"
  | "too_long"
  | "too_small"
  | "too_big"
  | "min_items"
  | "max_items"
  | "invalid_email"
  | "invalid_url"
  | "invalid_date"
  | "invalid_datetime"
  | "invalid_time"
  | "invalid_phone"
  | "invalid_option"
  | "invalid_number"
  | "invalid_type"
  | "invalid_format"
  | "unknown_field"
  | "custom"
  | "invalid";

export type ValidationParams = Record<string, string | number | boolean>;

// One invalid field, in a shape a form can show next to the input it belongs
// to. `field` is the zod path joined with dots ("user.firstName",
// "educations.0.school"); an empty string means the error is about the whole
// request (for example a `.refine` on the object). `message` is English and
// human-readable; `rule` + `params` let a client show it in its own language.
export interface FieldError {
  field: string;
  code: string;
  rule: ValidationRule;
  params?: ValidationParams;
  message: string;
}

export type ValidationLocation = "body" | "query" | "params";

// The raw issue handed to an error map and a final issue parsed with
// `reportInput` both carry the fields read here.
type IssueLike = z.core.$ZodRawIssue | (z.core.$ZodIssue & { input?: unknown });

interface Described {
  rule: ValidationRule;
  params?: ValidationParams;
  message?: string;
}

const isBlank = (input: unknown) =>
  input === undefined ||
  input === null ||
  (typeof input === "string" && input.trim() === "");

const plural = (n: number, one: string, many: string) =>
  `${n} ${n === 1 ? one : many}`;

const REQUIRED: Described = {
  rule: "required",
  message: "This field is required.",
};

const FORMATS: Record<string, Described> = {
  email: { rule: "invalid_email", message: "Enter a valid email address." },
  url: {
    rule: "invalid_url",
    message: "Enter a valid URL, for example https://example.com.",
  },
  uuid: { rule: "invalid_option", message: "Select a valid option." },
  guid: { rule: "invalid_option", message: "Select a valid option." },
  date: {
    rule: "invalid_date",
    message: "Enter a valid date (YYYY-MM-DD).",
  },
  datetime: {
    rule: "invalid_datetime",
    message: "Enter a valid date and time.",
  },
  time: { rule: "invalid_time", message: "Enter a valid time (HH:MM)." },
  e164: {
    rule: "invalid_phone",
    message:
      "Enter a valid phone number in international format, for example +491701234567.",
  },
};

export const describeIssue = (issue: IssueLike): Described => {
  switch (issue.code) {
    case "invalid_type": {
      if (isBlank(issue.input)) return REQUIRED;
      const expected = String(issue.expected);
      if (expected === "number" || expected === "int" || expected === "bigint")
        return { rule: "invalid_number", message: "Must be a number." };
      if (expected === "date")
        return { rule: "invalid_date", message: "Enter a valid date." };
      return {
        rule: "invalid_type",
        params: { expected },
        message:
          expected === "boolean"
            ? "Must be yes or no."
            : expected === "array"
              ? "Must be a list."
              : `Must be a ${expected}.`,
      };
    }

    case "too_small": {
      const min = Number(issue.minimum);
      if (issue.origin === "string") {
        if (min <= 1 || isBlank(issue.input)) return REQUIRED;
        return {
          rule: "too_short",
          params: { min },
          message: `Must be at least ${plural(min, "character", "characters")}.`,
        };
      }
      if (issue.origin === "array" || issue.origin === "set")
        return {
          rule: "min_items",
          params: { min },
          message: `Select at least ${plural(min, "item", "items")}.`,
        };
      const inclusive = issue.inclusive !== false;
      return {
        rule: "too_small",
        params: { min, inclusive },
        message: inclusive
          ? `Must be at least ${min}.`
          : `Must be greater than ${min}.`,
      };
    }

    case "too_big": {
      const max = Number(issue.maximum);
      if (issue.origin === "string")
        return {
          rule: "too_long",
          params: { max },
          message: `Must be at most ${plural(max, "character", "characters")}.`,
        };
      if (issue.origin === "array" || issue.origin === "set")
        return {
          rule: "max_items",
          params: { max },
          message: `Select at most ${plural(max, "item", "items")}.`,
        };
      const inclusive = issue.inclusive !== false;
      return {
        rule: "too_big",
        params: { max, inclusive },
        message: inclusive
          ? `Must be at most ${max}.`
          : `Must be less than ${max}.`,
      };
    }

    case "invalid_format":
      if (isBlank(issue.input)) return REQUIRED;
      return (
        FORMATS[issue.format] ?? {
          rule: "invalid_format",
          message: "Has an invalid format.",
        }
      );

    case "invalid_value": {
      if (isBlank(issue.input)) return REQUIRED;
      const values = issue.values.map(String);
      return values.length > 1 && values.length <= 10
        ? {
            rule: "invalid_option",
            params: { values: values.join(", ") },
            message: `Must be one of: ${values.join(", ")}.`,
          }
        : { rule: "invalid_option", message: "Select a valid option." };
    }

    case "unrecognized_keys":
      return {
        rule: "unknown_field",
        params: { keys: issue.keys.join(", ") },
        message: `Unknown ${issue.keys.length === 1 ? "field" : "fields"}: ${issue.keys.join(", ")}.`,
      };

    case "invalid_union":
      if (isBlank(issue.input)) return REQUIRED;
      return { rule: "invalid", message: "Has an invalid value." };

    case "custom":
      return { rule: "custom" };

    default:
      return { rule: "invalid" };
  }
};

// Human-readable messages for zod's built-in checks. Passed to `safeParse` as
// the per-parse error map, so a message written on the schema itself (for
// example a `.refine(..., { message })`) still wins. Returning `undefined`
// falls back to zod's own message.
export const humanErrorMap = (issue: z.core.$ZodRawIssue): string | undefined =>
  describeIssue(issue).message;

// Expects issues parsed with `reportInput: true`, so a blank value can be told
// apart from a wrong one. The input itself is never copied into the result.
export const toFieldErrors = (
  issues: readonly (z.core.$ZodIssue & { input?: unknown })[],
): FieldError[] =>
  issues.map((issue) => {
    const { rule, params } = describeIssue(issue);
    return {
      field: issue.path.map(String).join("."),
      code: issue.code,
      rule,
      ...(params ? { params } : {}),
      message: issue.message,
    };
  });

const LOCATION_NOUN: Record<ValidationLocation, string> = {
  body: "fields",
  query: "query parameters",
  params: "URL parameters",
};

// A readable one-line summary for clients that only show `error`, e.g.
// "courseName: This field is required." or a short list for several fields.
export const summarizeFieldErrors = (
  errors: readonly Pick<FieldError, "field" | "message">[],
  location: ValidationLocation = "body",
): string => {
  const line = (e: Pick<FieldError, "field" | "message">) =>
    e.field ? `${e.field}: ${e.message}` : e.message;
  if (errors.length === 0) return "The request is invalid.";
  if (errors.length === 1) return line(errors[0]!);
  return `Please correct the following ${LOCATION_NOUN[location]}: ${errors
    .slice(0, 5)
    .map(line)
    .join(" ")}${errors.length > 5 ? ` (+${errors.length - 5} more)` : ""}`;
};

// Options every validate* middleware parses with.
export const VALIDATION_PARSE_OPTIONS = {
  error: humanErrorMap,
  reportInput: true,
} as const;

// The 400 every validate* middleware throws. The error handler serialises it
// as `{ error, message, errors, issues }`: `errors` is the per-field list
// forms read, `issues` keeps the zod issues (minus the submitted values) for
// existing clients.
export const validationHttpError = (
  error: z.ZodError,
  location: ValidationLocation = "body",
) => {
  const raw = error.issues as (z.core.$ZodIssue & { input?: unknown })[];
  const errors = toFieldErrors(raw);
  const issues = raw.map(({ input: _input, ...issue }) => issue);
  return createHttpError(400, summarizeFieldErrors(errors, location), {
    errors,
    issues,
  });
};
