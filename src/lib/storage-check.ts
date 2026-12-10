export const EXIT_OK = 0;
export const EXIT_UNREADABLE = 2;
export const EXIT_REVOKED = 3;
export const EXIT_REVOKED_TOO_LONG = 4;

interface CheckLogger {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export const runStorageCheck = async ({
  fetchHealth,
  log,
  attempts = 3,
  delayMs = 5_000,
}: {
  fetchHealth: () => Promise<unknown>;
  log: CheckLogger;
  attempts?: number;
  delayMs?: number;
}): Promise<number> => {
  let body: unknown;
  for (let i = 1; ; i++) {
    try {
      body = await fetchHealth();
      break;
    } catch (err) {
      // A deploy restart can hit the hourly run: try again before alerting.
      if (i >= attempts) {
        const reason = err instanceof Error ? err.name : "unknown";
        log.error({ reason }, "storage check could not read /health/storage");
        return EXIT_UNREADABLE;
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  const { state, reason, revokedSince, alert } = (body ?? {}) as Record<
    string,
    unknown
  >;
  if (state !== "ok" && state !== "degraded" && state !== "revoked") {
    log.error({ reason: "bad_payload" }, "storage check got an unexpected answer");
    return EXIT_UNREADABLE;
  }
  if (state !== "revoked") {
    log.info({ state }, "storage ok");
    return EXIT_OK;
  }
  // Only known codes and a valid date are logged, whatever the answer holds.
  const fields = {
    state,
    reason:
      reason === "assume_denied" ||
      reason === "policy_denied" ||
      reason === "transient"
        ? reason
        : null,
    revokedSince:
      typeof revokedSince === "string" && !Number.isNaN(Date.parse(revokedSince))
        ? new Date(revokedSince).toISOString()
        : null,
  };
  if (alert === true) {
    log.error(fields, "firm storage has been revoked for more than 7 days");
    return EXIT_REVOKED_TOO_LONG;
  }
  log.error(fields, "firm storage is revoked");
  return EXIT_REVOKED;
};
