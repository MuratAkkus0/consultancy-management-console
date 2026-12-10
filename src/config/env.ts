import { z } from "zod";

/**
 * The single source of truth for all environment variables.
 * When you add a new environment variable, add it here as well. Otherwise, type safety will be lost.
 */
const emptyAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === "" ? undefined : value), schema);

const EnvSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("production"),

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

    // Web Push (VAPID). Push is enabled only when all three are set.
    VAPID_PUBLIC_KEY: z.string().optional(),
    VAPID_PRIVATE_KEY: z.string().optional(),
    VAPID_SUBJECT: z
      .union([z.literal(""), z.string().regex(/^(mailto:|https:\/\/)/)])
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV === "production" && !value.PASSPORT_ENC_KEY) {
      ctx.addIssue({
        code: "custom",
        path: ["PASSPORT_ENC_KEY"],
        message: "is required in production (openssl rand -base64 32)",
      });
    }
  });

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
