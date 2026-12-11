import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStorageHealth, REVOKED_ALERT_AFTER_MS } from "./storage-state.js";
import { createFileRevokedSinceStore } from "./storage-state-store.js";

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "storage-state-"));
  dirs.push(d);
  return join(d, "sub", "storage-state.json");
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("file store for revokedSince", () => {
  it("a missing or corrupt file loads as null", () => {
    const path = tmp();
    expect(createFileRevokedSinceStore(path).load()).toBeNull();
    const store = createFileRevokedSinceStore(path);
    store.save(1);
    writeFileSync(path, "not json");
    expect(store.load()).toBeNull();
  });

  it("the state persists across a restart (new health object, same file)", () => {
    const path = tmp();
    let t = 1_000;
    const first = createStorageHealth(() => t, { store: createFileRevokedSinceStore(path) });
    first.probeFailed("assume_denied");
    first.probeFailed("assume_denied");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ revokedSince: 1_000 });

    t = 1_000 + REVOKED_ALERT_AFTER_MS + 1;
    const second = createStorageHealth(() => t, { store: createFileRevokedSinceStore(path) });
    second.probeFailed("assume_denied");
    second.probeFailed("assume_denied");
    expect(second.status()).toMatchObject({ state: "revoked", alert: true });

    second.probeSucceeded();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ revokedSince: null });
  });

  it("an unwritable path never throws", () => {
    // A directory path that sits under a regular file fails with ENOTDIR on
    // every OS and for every user (root included), unlike a /proc path.
    const blocker = tmp();
    mkdirSync(dirname(blocker), { recursive: true });
    writeFileSync(blocker, "x");
    const store = createFileRevokedSinceStore(join(blocker, "nested", "state.json"));
    expect(() => store.save(1)).not.toThrow();
  });
});
