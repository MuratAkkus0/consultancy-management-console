import { env } from "./env.js";

export const config = {
  env: env.NODE_ENV,
  isDev: env.NODE_ENV === "development",
  isProd: env.NODE_ENV === "production",
  isTest: env.NODE_ENV === "test",

  server: {
    port: env.APP_PORT,
    cors: {
      origin: env.ALLOWED_ORIGINS,
      credentials: true,
    },
    trustedProxyHops: env.TRUSTED_PROXY_HOPS,
  },

  s3: {
    region: env.AWS_REGION,
    bucket: env.AWS_STUDENT_DOCUMENTS_BUCKET_NAME,
    credentials: {
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
    },
    sse: {
      algorithm: env.S3_SSE_ALGORITHM,
      // A KMS key id only means something together with aws:kms.
      kmsKeyId:
        env.S3_SSE_ALGORITHM === "aws:kms" ? env.S3_SSE_KMS_KEY_ID : undefined,
    },
  },

  s3DeletionWorker: {
    enabled: env.S3_DELETION_WORKER_ENABLED && env.NODE_ENV !== "test",
    intervalMs: 60_000,
  },

  pendingUploadCleanup: {
    enabled: env.PENDING_UPLOAD_CLEANUP_ENABLED && env.NODE_ENV !== "test",
    intervalMs: 15 * 60_000,
    marginSeconds: env.PENDING_UPLOAD_CLEANUP_MARGIN_SECONDS,
  },

  db: {
    url: env.DATABASE_URL,
    sslCa: env.DATABASE_SSL_CA,
    poolMin: 2,
    poolMax: 10,
    idleTimeoutMs: 30_000,
  },

  rateLimit: {
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    max: env.RATE_LIMIT_MAX,
  },

  log: {
    level: env.LOG_LEVEL,
  },

  passportEncryption: {
    key: env.PASSPORT_ENC_KEY,
    keyId: env.PASSPORT_ENC_KEY_ID,
    previousKeys: env.PASSPORT_ENC_PREVIOUS_KEYS,
    revealLimitPerHour: env.PASSPORT_REVEAL_LIMIT_PER_HOUR,
  },

  smtp: env.SMTP_HOST
    ? {
        host: env.SMTP_HOST,
        port: env.SMTP_PORT!,
        user: env.SMTP_USER!,
        pass: env.SMTP_PASS!,
      }
    : null,
} as const;
