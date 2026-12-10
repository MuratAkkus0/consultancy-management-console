// Health of the firm's bucket (AKK-810 A2/A4, Aegis addendum):
//   ok        everything works
//   degraded  something failed; requests are still tried
//   revoked   two consecutive probes were refused at AssumeRole: the firm
//             removed our access. Requests fail fast with 503, no fallback.
export type StorageState = "ok" | "degraded" | "revoked";

// Generic reason codes only; nothing here may identify the firm's account.
export type StorageReason =
  | "assume_denied"
  | "policy_denied"
  | "transient"
  | null;

export type Failure = "assume_denied" | "policy_denied" | "transient";

export const REVOKED_AFTER_DENIED_PROBES = 2;
export const REVOKED_ALERT_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export interface StorageStatus {
  state: StorageState;
  reason: StorageReason;
  since: string;
}

export const createStorageHealth = (now: () => number = Date.now) => {
  let state: StorageState = "ok";
  let reason: StorageReason = null;
  let since = now();
  let revokedSince: number | null = null;
  let deniedProbes = 0;

  const set = (next: StorageState, why: StorageReason) => {
    if (next !== state) since = now();
    if (next === "revoked" && state !== "revoked") revokedSince = now();
    if (next !== "revoked") revokedSince = null;
    state = next;
    reason = why;
  };

  return {
    status: (): StorageStatus => ({
      state,
      reason,
      since: new Date(since).toISOString(),
    }),
    state: () => state,
    isRevoked: () => state === "revoked",
    // Revoked for longer than a week: the caller raises an alert.
    revokedTooLong: () =>
      revokedSince !== null && now() - revokedSince > REVOKED_ALERT_AFTER_MS,

    probeSucceeded: () => {
      deniedProbes = 0;
      set("ok", null);
    },
    probeFailed: (failure: Failure) => {
      if (failure === "assume_denied") {
        deniedProbes += 1;
        set(
          deniedProbes >= REVOKED_AFTER_DENIED_PROBES ? "revoked" : "degraded",
          "assume_denied",
        );
        return;
      }
      if (failure === "policy_denied") {
        // AssumeRole worked, so the firm did not revoke: the role was
        // narrowed. Degraded with its own reason.
        deniedProbes = 0;
        set("degraded", "policy_denied");
        return;
      }
      // A network blip breaks the "consecutive" run but must not clear a
      // revocation we already established.
      deniedProbes = 0;
      if (state !== "revoked") set("degraded", "transient");
    },
    // A failure seen by a user request. Never counts towards `revoked`
    // (only probes do) and never un-revokes.
    operationFailed: (failure: Failure) => {
      if (state === "ok") set("degraded", failure);
    },
  };
};

export type StorageHealth = ReturnType<typeof createStorageHealth>;
