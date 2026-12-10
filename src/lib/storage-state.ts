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

// Keeps the time the storage entered `revoked` across restarts (AKK-827).
// Must never throw: a broken state file may not take storage handling down.
export interface RevokedSinceStore {
  load: () => number | null;
  save: (revokedSince: number | null) => void;
}

export interface StorageStatus {
  state: StorageState;
  reason: StorageReason;
  since: string;
  // Generic fields for /health/storage (AKK-827): when the revocation began
  // (null when not revoked) and whether it is older than 7 days.
  revokedSince: string | null;
  alert: boolean;
}

export const createStorageHealth = (
  now: () => number = Date.now,
  { store }: { store?: RevokedSinceStore } = {},
) => {
  let state: StorageState = "ok";
  let reason: StorageReason = null;
  let since = now();
  // After a restart the state starts `ok`, but a revocation recorded before
  // it is still the real start of the revocation.
  let revokedSince: number | null = store?.load() ?? null;
  let deniedProbes = 0;

  const setRevokedSince = (value: number | null) => {
    if (value === revokedSince) return;
    revokedSince = value;
    store?.save(value);
  };

  const set = (next: StorageState, why: StorageReason) => {
    if (next !== state) since = now();
    if (next === "revoked" && revokedSince === null) setRevokedSince(now());
    // Only a working AssumeRole ends the revocation. A `degraded` right after
    // a restart (first denied probe) keeps the recorded start.
    if (next === "ok" || why === "policy_denied") setRevokedSince(null);
    state = next;
    reason = why;
  };

  const revokedTooLong = () =>
    revokedSince !== null && now() - revokedSince > REVOKED_ALERT_AFTER_MS;

  return {
    status: (): StorageStatus => ({
      state,
      reason,
      since: new Date(since).toISOString(),
      revokedSince:
        revokedSince === null ? null : new Date(revokedSince).toISOString(),
      alert: state === "revoked" && revokedTooLong(),
    }),
    state: () => state,
    isRevoked: () => state === "revoked",
    // Revoked for longer than a week: the caller raises an alert.
    revokedTooLong,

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
