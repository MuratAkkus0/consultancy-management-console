import { describe, expect, it } from "vitest";
import { createStorageHealth, REVOKED_ALERT_AFTER_MS } from "./storage-state.js";

describe("storage health state machine", () => {
  it("starts ok", () => {
    expect(createStorageHealth().status()).toMatchObject({ state: "ok", reason: null });
  });

  it("needs two consecutive denied probes to revoke", () => {
    const h = createStorageHealth();
    h.probeFailed("assume_denied");
    expect(h.state()).toBe("degraded");
    h.probeFailed("assume_denied");
    expect(h.state()).toBe("revoked");
  });

  it("a transient probe between two denials breaks the run", () => {
    const h = createStorageHealth();
    h.probeFailed("assume_denied");
    h.probeFailed("transient");
    h.probeFailed("assume_denied");
    expect(h.state()).toBe("degraded");
  });

  it("request failures never revoke and never undo a revocation", () => {
    const h = createStorageHealth();
    h.operationFailed("assume_denied");
    h.operationFailed("assume_denied");
    h.operationFailed("assume_denied");
    expect(h.state()).toBe("degraded");
    h.probeFailed("assume_denied");
    h.probeFailed("assume_denied");
    expect(h.state()).toBe("revoked");
    h.operationFailed("transient");
    h.probeFailed("transient");
    expect(h.state()).toBe("revoked");
  });

  it("a policy denial after a working AssumeRole is degraded, not revoked", () => {
    const h = createStorageHealth();
    h.probeFailed("assume_denied");
    h.probeFailed("policy_denied");
    expect(h.status()).toMatchObject({ state: "degraded", reason: "policy_denied" });
    h.probeFailed("assume_denied");
    expect(h.state()).toBe("degraded"); // the run restarted
  });

  it("a successful probe recovers from any state", () => {
    const h = createStorageHealth();
    h.probeFailed("assume_denied");
    h.probeFailed("assume_denied");
    h.probeSucceeded();
    expect(h.status()).toMatchObject({ state: "ok", reason: null });
  });

  it("flags a revocation older than 7 days", () => {
    let t = 0;
    const h = createStorageHealth(() => t);
    h.probeFailed("assume_denied");
    h.probeFailed("assume_denied");
    t = REVOKED_ALERT_AFTER_MS - 1;
    expect(h.revokedTooLong()).toBe(false);
    t = REVOKED_ALERT_AFTER_MS + 1;
    expect(h.revokedTooLong()).toBe(true);
    h.probeSucceeded();
    expect(h.revokedTooLong()).toBe(false);
  });
});
