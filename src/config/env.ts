import { z } from "zod";
import { SUPPORTED_LOCALES } from "../lib/locale.js";

/**
 * The single source of truth for all environment variables.
 * When you add a new environment variable, add it here as well. Otherwise, type safety will be lost.
 */
const emptyAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema);

// Regions a firm-owned bucket may live in (AKK-810, GDPR: EU only).
export const FIRM_S3_REGION_ALLOW_LIST = [
  "eu-central-1",
  "eu-central-2",
  "eu-west-1",
  "eu-west-2",
  "eu-west-3",
  "eu-north-1",
  "eu-south-1",
  "eu-south-2",
] as const;

const EnvObjectSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),

  APP_PORT: z.coerce.number().int().positive().default(3001),
  // Interface the HTTP server binds to. Loopback by default: in production
  // Caddy is the only way in. Set 0.0.0.0 to reach a dev server from the LAN.
  APP_LISTEN_HOST: z.string().min(1).default("127.0.0.1"),
  APP_WEB_URL: z.url(),
  APP_WEB_HOST: z.string(),

  // The organisation running this installation, as shown in emails and the
  // API docs. An empty value in the .env file counts as unset.
  APP_NAME: z.string().min(1).default("Consultancy Console"),
  SUPPORT_EMAIL: emptyAsUnset(z.email().optional()),
  SUPPORT_PHONE: emptyAsUnset(z.string().optional()),
  EMAIL_LOGO_URL: emptyAsUnset(z.url().optional()),
  // Language of new accounts without a choice and of e-mails to users with no
  // stored language. Stays Turkish unless the installation sets it.
  APP_DEFAULT_LANGUAGE: emptyAsUnset(z.enum(SUPPORTED_LOCALES).default("tr")),

  // DATABASE_URL — Postgres connection string
  DATABASE_URL: z.url(),
  // Path to a CA bundle. Set it only when the database is reached over an
  // untrusted network; a loopback connection needs no TLS.
  DATABASE_SSL_CA: z.string().optional(),

  // AWS
  AWS_STUDENT_DOCUMENTS_BUCKET_NAME: z.string(),
  AWS_REGION: z.string(),
  AWS_REDIS_URL: z.string(),
  AWS_ACCESS_KEY_ID: z.string(),
  AWS_SECRET_ACCESS_KEY: z.string(),
  // Server-side encryption signed into every presigned upload URL. AES256 is
  // SSE-S3; aws:kms uses the bucket's KMS key, or S3_SSE_KMS_KEY_ID when set.
  S3_SSE_ALGORITHM: z.enum(["AES256", "aws:kms"]).default("AES256"),
  S3_SSE_KMS_KEY_ID: emptyAsUnset(z.string().optional()),

  // Firm-owned documents bucket (AKK-810). STORAGE_MODE=own (default) keeps
  // every document in the installation's own bucket above. In "firm" mode new
  // documents go to the firm's bucket, reached by STS AssumeRole into the
  // firm's role with an ExternalId. The broker credentials are a dedicated IAM
  // user that may only sts:AssumeRole into that one role; they are NOT the
  // AWS_ACCESS_KEY_ID pair above (which keeps serving legacy rows, invoices
  // and site content). All FIRM_* values are set together or not at all.
  STORAGE_MODE: z.enum(["own", "firm"]).default("own"),
  FIRM_S3_BUCKET: emptyAsUnset(
    z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
        "must be a valid S3 bucket name",
      )
      .optional(),
  ),
  FIRM_S3_REGION: emptyAsUnset(
    z
      .enum(FIRM_S3_REGION_ALLOW_LIST, {
        error: `must be one of: ${FIRM_S3_REGION_ALLOW_LIST.join(", ")}`,
      })
      .optional(),
  ),
  FIRM_S3_ROLE_ARN: emptyAsUnset(
    z
      .string()
      .regex(
        /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/,
        "must be an IAM role ARN",
      )
      .optional(),
  ),
  // At least 32 random characters, one per firm. Never logged or echoed.
  FIRM_S3_EXTERNAL_ID: emptyAsUnset(
    z
      .string()
      .min(32, "must be at least 32 characters")
      .regex(/^[\w+=,.@:/-]+$/, "contains characters STS does not accept")
      .optional(),
  ),
  FIRM_BROKER_ACCESS_KEY_ID: emptyAsUnset(z.string().optional()),
  FIRM_BROKER_SECRET_ACCESS_KEY: emptyAsUnset(z.string().optional()),

  // SEED
  SEED_ADMIN_EMAIL: z.string().optional(),
  SEED_ADMIN_PASSWORD: z.string().optional(),

  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),

  ALLOWED_ORIGINS: z
    .string()
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url()).min(1)),

  // In-process worker that deletes queued S3 objects (GDPR erasure). Accepts
  // only "true" (default) or "false"; any other value fails validation at
  // startup. Always off when NODE_ENV=test, whatever this flag says.
  S3_DELETION_WORKER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),

  // In-process job that removes abandoned pending uploads (document/invoice
  // rows whose presigned upload URL expired without a confirm) and queues
  // their S3 keys for deletion. Off in tests regardless of this flag.
  PENDING_UPLOAD_CLEANUP_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  // Grace period on top of the presigned URL lifetime (URL_TTL_SECONDS)
  // before a pending row counts as abandoned. Default 1 hour, max 30 days.
  PENDING_UPLOAD_CLEANUP_MARGIN_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .max(30 * 24 * 60 * 60)
    .default(3600),

  // Erasure ledger file (AKK-542, F7): one JSONL line per account erasure,
  // replayed after a backup restore. Absolute path, outside the dump
  // directory. Required in production: the API server and the replay job
  // refuse to start without it, and an erasure fails closed (500). The
  // backend systemd unit sets it to %h/state/erasure-ledger.jsonl. Unset
  // elsewhere disables the ledger (local development, tests).
  ERASURE_LEDGER_PATH: emptyAsUnset(
    z
      .string()
      .refine((p) => p.startsWith("/"), "must be an absolute path")
      .optional(),
  ),

  // Retention defaults (AKK-813), used when an installation has no
  // retention_settings row yet. The admin changes them in the app afterwards.
  RETENTION_DOCUMENTS_DAYS: z.coerce
    .number()
    .int()
    .min(30)
    .max(730)
    .default(90),
  RETENTION_ACCOUNT_DATA_DAYS: z.coerce
    .number()
    .int()
    .min(30)
    .max(3650)
    .default(180),
  RETENTION_INACTIVITY_MONTHS: z.coerce
    .number()
    .int()
    .min(6)
    .max(120)
    .default(24),
  // Daily purge job (AKK-813). Off in tests regardless of this flag.
  RETENTION_JOB_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),

  // Passport-number encryption at rest (AKK-809). AES-256-GCM key, 32 random
  // bytes as base64 (openssl rand -base64 32). Required in production: the
  // server refuses to start without it. Never commit it, never log it.
  // PASSPORT_ENC_KEY_ID names the current key and is stored with every value
  // so a rotated key can still decrypt old rows; PASSPORT_ENC_PREVIOUS_KEYS
  // lists retired keys as "kid:base64,kid:base64".
  PASSPORT_ENC_KEY: emptyAsUnset(
    z
      .string()
      .refine(
        (v) => Buffer.from(v, "base64").length === 32,
        "must be 32 bytes, base64 encoded (openssl rand -base64 32)",
      )
      .optional(),
  ),
  PASSPORT_ENC_KEY_ID: emptyAsUnset(
    z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,32}$/, "1-32 chars: letters, digits, _ or -")
      .default("k1"),
  ),
  PASSPORT_ENC_PREVIOUS_KEYS: emptyAsUnset(
    z
      .string()
      .refine(
        (v) =>
          v.split(",").every((entry) => {
            const [kid, key, ...extra] = entry.trim().split(":");
            return (
              extra.length === 0 &&
              /^[A-Za-z0-9_-]{1,32}$/.test(kid ?? "") &&
              Buffer.from(key ?? "", "base64").length === 32
            );
          }),
        'must be "kid:base64key" pairs separated by commas, keys of 32 bytes',
      )
      .optional(),
  ),

  // Reveals of a full passport number allowed per user and hour.
  PASSPORT_REVEAL_LIMIT_PER_HOUR: z.coerce
    .number()
    .int()
    .positive()
    .default(10),

  // Where the time the firm's storage entered `revoked` is kept, so a restart
  // or deploy does not reset the 7-day alert clock (AKK-827). Absolute path.
  // The backend systemd unit sets it to %h/state/storage-state.json. Unset
  // keeps it in memory only (local development, tests).
  STORAGE_STATE_PATH: emptyAsUnset(
    z
      .string()
      .refine((p) => p.startsWith("/"), "must be an absolute path")
      .optional(),
  ),

  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace"])
    .default("info"),

  // Rate limit
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(100),
  TRUSTED_PROXY_HOPS: z.coerce.number().int(),

  // Email service
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  SMTP_FROM: z.email().optional(),
  // Not z.coerce.boolean(): that turns every non-empty string, "false"
  // included, into true. "1"/"0" are accepted so existing setups keep booting.
  SMTP_SECURE: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),

  // Optional allowlist for outgoing mail (demo installation): a comma list of
  // full addresses (a@b.c) or domains (@b.c or b.c). When set, sendMail drops
  // every recipient not on it. Unset sends to everyone, as before.
  MAIL_RECIPIENT_ALLOWLIST: emptyAsUnset(
    z
      .string()
      .transform((s) =>
        s
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean),
      )
      .optional(),
  ),

  // Self-service sign-up. "false" turns POST /api/auth/sign-up/email off
  // (demo installation). Not z.coerce.boolean(), see SMTP_SECURE.
  AUTH_SIGNUP_ENABLED: emptyAsUnset(
    z
      .enum(["true", "false"])
      .default("true")
      .transform((value) => value === "true"),
  ),

  // Demo prospect logins (src/jobs/demo-login.ts). The job runs only when
  // DEMO_LOGIN_ENABLED=true AND APP_WEB_HOST is demo.akkusstudio.com.
  DEMO_LOGIN_ENABLED: emptyAsUnset(
    z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
  ),
  // The only address the job mails a new password to (must pass the allowlist).
  DEMO_LOGIN_CREDENTIAL_TO: emptyAsUnset(z.email().optional()),
  // JSON file holding label + expiry of the prospect logins. Absolute path.
  DEMO_LOGIN_STATE_FILE: emptyAsUnset(
    z
      .string()
      .refine((p) => p.startsWith("/"), "must be an absolute path")
      .optional(),
  ),

  // Web Push (VAPID). Push is enabled only when all three are set.
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z
    .union([z.literal(""), z.string().regex(/^(mailto:|https:\/\/)/)])
    .optional(),
});

const EnvSchema = EnvObjectSchema.superRefine((value, ctx) => {
  if (value.NODE_ENV === "production" && !value.PASSPORT_ENC_KEY) {
    ctx.addIssue({
      code: "custom",
      path: ["PASSPORT_ENC_KEY"],
      message: "is required in production (openssl rand -base64 32)",
    });
  }
  withFirmRules(value, ctx);
});

const FIRM_KEYS = [
  "FIRM_S3_BUCKET",
  "FIRM_S3_ROLE_ARN",
  "FIRM_S3_EXTERNAL_ID",
  "FIRM_BROKER_ACCESS_KEY_ID",
  "FIRM_BROKER_SECRET_ACCESS_KEY",
] as const;

// The firm settings only work as a complete set. A partial set is a
// misconfiguration even in "own" mode, where a complete set keeps rows that
// were migrated to the firm bucket readable.
const withFirmRules = (
  value: z.infer<typeof EnvObjectSchema>,
  ctx: z.RefinementCtx,
) => {
  const set = FIRM_KEYS.filter((key) => value[key] !== undefined);
  const needed = value.STORAGE_MODE === "firm" || set.length > 0;
  if (!needed) return;
  for (const key of FIRM_KEYS) {
    if (value[key] === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message:
          value.STORAGE_MODE === "firm"
            ? "is required when STORAGE_MODE=firm"
            : "is required when any FIRM_* value is set",
      });
    }
  }
};

// Validate
const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Error: Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

// export type-safe env
export const env = parsed.data;

export type Env = z.infer<typeof EnvSchema>;
