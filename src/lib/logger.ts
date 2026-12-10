import { pino, type DestinationStream, type LoggerOptions } from "pino";
import { config } from "../config/config.js";
import { serializeError } from "./log-fields.js";

// Defence in depth: request serializers never emit headers or bodies, but an
// object passed to a log call by hand still must not leak credentials or
// personal data (AKK-142). better-auth hands its context over as `args`, which
// can carry a whole user row.
export const REDACT_PATHS = [
  "password",
  "*.password",
  "*.*.password",
  "token",
  "*.token",
  "*.*.token",
  "secret",
  "*.secret",
  "email",
  "*.email",
  "*.*.email",
  "phone",
  "*.phone",
  "passportNumber",
  "*.passportNumber",
  "*.*.passportNumber",
  "*.*.*.passportNumber",
  "passport_number",
  "*.passport_number",
  "*.*.passport_number",
  "*.*.*.passport_number",
  "passportNumberEnc",
  "*.passportNumberEnc",
  "*.*.passportNumberEnc",
  "passport_number_enc",
  "*.passport_number_enc",
  "args[*].user",
  "args[*].email",
  "headers.authorization",
  "headers.cookie",
  '*.headers["set-cookie"]',
];

export const loggerOptions: LoggerOptions = {
  level: config.isTest ? "silent" : config.log.level,
  // journald already records the pid and hostname of every line.
  base: null,
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: { paths: REDACT_PATHS, censor: "[redacted]" },
  serializers: { err: serializeError },
};

// Specs pass their own stream and level to read back what would be written.
export const createLogger = (
  destination: DestinationStream,
  overrides: LoggerOptions = {},
) => pino({ ...loggerOptions, ...overrides }, destination);

export const logger = pino({
  ...loggerOptions,
  // pino-pretty is a devDependency: production installs with --omit=dev and
  // writes plain JSON for journald and jq.
  ...(config.isDev && {
    transport: {
      target: "pino-pretty",
      options: { translateTime: "SYS:HH:MM:ss.l" },
    },
  }),
});
