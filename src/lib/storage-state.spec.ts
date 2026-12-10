import { describe, expect, it } from "vitest";
import {
  createStorageHealth,
  REVOKED_ALERT_AFTER_MS,
  type RevokedSinceStore,
} from "./storage-state.js";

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

  describe("revokedSince persistence (AKK-827)", () => {
    const memoryStore = (initial: number | null = null) => {
      const box = { value: initial };
      const store: RevokedSinceStore = {
        load: () => box.value,
        save: (v) => {
          box.value = v;
        },
      };
      return { box, store };
    };
    const revoke = (h: ReturnType<typeof createStorageHealth>) => {
      h.probeFailed("assume_denied");
      h.probeFailed("assume_denied");
    };

    it("writes the time of the revocation and exposes it", () => {
      const { box, store } = memoryStore();
      const h = createStorageHealth(() => 1_000, { store });
      expect(h.status()).toMatchObject({ revokedSince: null, alert: false });
      revoke(h);
      expect(box.value).toBe(1_000);
      expect(h.status().revokedSince).toBe(new Date(1_000).toISOString());
    });

    it("survives a restart: the clock is not reset and the alert fires", () => {
      const { box, store } = memoryStore();
      let t = 1_000;
      revoke(createStorageHealth(() => t, { store }));
      t = 1_000 + REVOKED_ALERT_AFTER_MS - 60_000;
      // restart: a new instance on the same store
      const h = createStorageHealth(() => t, { store });
      expect(h.state()).toBe("ok");
      expect(h.revokedTooLong()).toBe(false);
      t += REVOKED_ALERT_AFTER_MS; // long after the restart, before any probe
      expect(h.status().alert).toBe(false); // alert only while revoked
      t -= REVOKED_ALERT_AFTER_MS;
      t += 120_000; // the boot probes are denied again, later than 7 days
      revoke(h);
      expect(box.value).toBe(1_000);
      expect(h.status()).toMatchObject({ state: "revoked", alert: true });
    });

    it("a first denied probe after a restart keeps the recorded start", () => {
      const { box, store } = memoryStore(5_000);
      const h = createStorageHealth(() => 9_000, { store });
      h.probeFailed("assume_denied");
      expect(h.state()).toBe("degraded");
      expect(box.value).toBe(5_000);
    });

    it("recovery clears it, also in the store", () => {
      const { box, store } = memoryStore(5_000);
      const h = createStorageHealth(() => 9_000, { store });
      h.probeSucceeded();
      expect(box.value).toBeNull();
      expect(h.status()).toMatchObject({ revokedSince: null, alert: false });
      expect(createStorageHealth(() => 9_000, { store }).status().revokedSince).toBeNull();
    });

    it("a policy denial (AssumeRole works) clears it", () => {
      const { box, store } = memoryStore();
      const h = createStorageHealth(() => 1, { store });
      revoke(h);
      h.probeFailed("policy_denied");
      expect(box.value).toBeNull();
    });
  });
});
