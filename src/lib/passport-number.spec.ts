// AKK-809: AES-256-GCM round trip, key handling, rotation, tamper detection
// and the public shape of a profile.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  PassportKeyError,
  buildKeyring,
  decryptPassportNumber,
  encryptPassportNumber,
  keyIdOf,
  passportColumns,
  passportLast4,
  publicPassportFields,
  withPublicPassport,
} from "./passport-number.js";

const newKey = () => randomBytes(32).toString("base64");
const USER = "00000000-0000-4000-8000-000000000005";
const NUMBER = "U12345678";

describe("passport number encryption", () => {
  it("round-trips and never stores the number in the blob", () => {
    const ring = buildKeyring(newKey(), "k1", undefined);
    const blob = encryptPassportNumber(NUMBER, USER, ring);

    expect(blob.includes(Buffer.from(NUMBER))).toBe(false);
    expect(decryptPassportNumber(blob, USER, ring)).toBe(NUMBER);
    expect(keyIdOf(blob)).toBe("k1");
  });

  it("uses a random nonce: the same value encrypts differently", () => {
    const ring = buildKeyring(newKey(), "k1", undefined);
    const a = encryptPassportNumber(NUMBER, USER, ring);
    const b = encryptPassportNumber(NUMBER, USER, ring);
    expect(a.equals(b)).toBe(false);
  });

  it("fails with the wrong key", () => {
    const blob = encryptPassportNumber(
      NUMBER,
      USER,
      buildKeyring(newKey(), "k1", undefined),
    );
    expect(() =>
      decryptPassportNumber(
        blob,
        USER,
        buildKeyring(newKey(), "k1", undefined),
      ),
    ).toThrow();
  });

  it("fails for an unknown key id", () => {
    const blob = encryptPassportNumber(
      NUMBER,
      USER,
      buildKeyring(newKey(), "k1", undefined),
    );
    expect(() =>
      decryptPassportNumber(
        blob,
        USER,
        buildKeyring(newKey(), "k2", undefined),
      ),
    ).toThrow(PassportKeyError);
  });

  it("rotation: old rows stay readable, new rows use the new key id", () => {
    const oldKey = newKey();
    const oldBlob = encryptPassportNumber(
      NUMBER,
      USER,
      buildKeyring(oldKey, "k1", undefined),
    );
    const rotated = buildKeyring(newKey(), "k2", `k1:${oldKey}`);

    expect(decryptPassportNumber(oldBlob, USER, rotated)).toBe(NUMBER);
    const fresh = encryptPassportNumber("X99", USER, rotated);
    expect(keyIdOf(fresh)).toBe("k2");
    expect(decryptPassportNumber(fresh, USER, rotated)).toBe("X99");
  });

  it("rejects a blob moved to another user, a tampered blob and junk", () => {
    const ring = buildKeyring(newKey(), "k1", undefined);
    const blob = encryptPassportNumber(NUMBER, USER, ring);

    expect(() =>
      decryptPassportNumber(blob, "00000000-0000-4000-8000-000000000055", ring),
    ).toThrow();
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] = tampered.at(-1)! ^ 1;
    expect(() => decryptPassportNumber(tampered, USER, ring)).toThrow();
    expect(() =>
      decryptPassportNumber(Buffer.from([9, 1]), USER, ring),
    ).toThrow(PassportKeyError);
    expect(() =>
      decryptPassportNumber(Buffer.from([1, 2, 3]), USER, ring),
    ).toThrow(PassportKeyError);
    expect(keyIdOf(Buffer.from([9]))).toBeNull();
  });

  it("binds the key id: a blob with a rewritten kid does not decrypt", () => {
    const key = newKey();
    const ring = buildKeyring(undefined, "k1", `k1:${key},k9:${key}`);
    const blob = encryptPassportNumber(
      NUMBER,
      USER,
      buildKeyring(key, "k1", undefined),
    );
    const forged = Buffer.from(blob);
    forged.write("k9", 2, "utf8"); // same key under another id
    expect(decryptPassportNumber(blob, USER, ring)).toBe(NUMBER);
    expect(() => decryptPassportNumber(forged, USER, ring)).toThrow();
  });

  it("restore test: a blob written before a restore reads back with the same key and not without it", () => {
    const key = newKey();
    const stored = encryptPassportNumber(
      NUMBER,
      USER,
      buildKeyring(key, "k1", undefined),
    ); // what the restored dump holds
    expect(
      decryptPassportNumber(stored, USER, buildKeyring(key, "k1", undefined)),
    ).toBe(NUMBER);
    expect(() =>
      decryptPassportNumber(
        stored,
        USER,
        buildKeyring(newKey(), "k1", undefined),
      ),
    ).toThrow();
  });

  it("encrypting without a configured key fails loudly", () => {
    expect(() =>
      encryptPassportNumber(
        NUMBER,
        USER,
        buildKeyring(undefined, "k1", undefined),
      ),
    ).toThrow(PassportKeyError);
  });

  it("uses the configured test key by default", () => {
    const blob = encryptPassportNumber(NUMBER, USER);
    expect(decryptPassportNumber(blob, USER)).toBe(NUMBER);
  });
});

describe("passport columns and public shape", () => {
  it("stores ciphertext and the last four digits, no plaintext", () => {
    const cols = passportColumns(`  ${NUMBER} `, USER);
    expect(cols.passportNumber).toBeNull();
    expect(cols.passportNumberLast4).toBe("5678");
    expect(decryptPassportNumber(cols.passportNumberEnc!, USER)).toBe(NUMBER);
  });

  it("an empty value clears all three columns", () => {
    expect(passportColumns("  ", USER)).toEqual({
      passportNumber: null,
      passportNumberEnc: null,
      passportNumberLast4: null,
    });
  });

  it("publicPassportFields drops the value and the blob", () => {
    const out = publicPassportFields({
      id: "p",
      passportNumber: null,
      passportNumberEnc: Buffer.from("x"),
      passportNumberLast4: "5678",
    });
    expect(out).toEqual({
      id: "p",
      passportNumberLast4: "5678",
      passportNumberSet: true,
    });
  });

  it("derives last4 from legacy plaintext before the backfill ran", () => {
    const out = publicPassportFields({ passportNumber: NUMBER });
    expect(out).toEqual({
      passportNumberLast4: "5678",
      passportNumberSet: true,
    });
    expect(JSON.stringify(out)).not.toContain(NUMBER);
  });

  it("reports not set when nothing is stored", () => {
    expect(publicPassportFields({ passportNumber: null })).toEqual({
      passportNumberLast4: null,
      passportNumberSet: false,
    });
  });

  it("withPublicPassport leaves users without a student profile alone", () => {
    const admin = { id: "a", studentProfile: null };
    expect(withPublicPassport(admin)).toBe(admin);
    expect(passportLast4("AB")).toBe("AB");
  });
});
