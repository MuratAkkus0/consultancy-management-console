// Passport number protection (AKK-809): AES-256-GCM at rest, last four digits
// for display. The full number leaves the server only through the reveal
// endpoint (students.service.revealPassportNumber); everything else goes
// through `publicPassportFields`.
//
// Blob layout (stored in student_profiles.passport_number_enc):
//   [version=1][kid length][kid utf8][12-byte nonce][16-byte tag][ciphertext]
// The key id travels with the value so a rotated key can still read old rows.
// Additional authenticated data = "<user id>:<kid>": a blob copied to another
// row, or with a rewritten key id, fails to decrypt.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { config } from "../config/config.js";

const VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface PassportKeyring {
  currentId: string;
  keys: Map<string, Buffer>;
}

export class PassportKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PassportKeyError";
  }
}

export const buildKeyring = (
  key: string | undefined,
  keyId: string,
  previousKeys: string | undefined,
): PassportKeyring => {
  const keys = new Map<string, Buffer>();
  for (const entry of previousKeys?.split(",") ?? []) {
    const [kid, material] = entry.trim().split(":");
    if (kid && material) keys.set(kid, Buffer.from(material, "base64"));
  }
  if (key) keys.set(keyId, Buffer.from(key, "base64"));
  return { currentId: keyId, keys };
};

const defaultKeyring = (): PassportKeyring =>
  buildKeyring(
    config.passportEncryption.key,
    config.passportEncryption.keyId,
    config.passportEncryption.previousKeys,
  );

const currentKey = (ring: PassportKeyring) => {
  const key = ring.keys.get(ring.currentId);
  if (key?.length !== 32) {
    throw new PassportKeyError("PASSPORT_ENC_KEY is not configured.");
  }
  return key;
};

const aad = (userId: string, kid: string) =>
  Buffer.from(`${userId}:${kid}`, "utf8");

export const encryptPassportNumber = (
  plain: string,
  userId: string,
  ring: PassportKeyring = defaultKeyring(),
): Buffer => {
  const kid = Buffer.from(ring.currentId, "utf8");
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", currentKey(ring), nonce);
  cipher.setAAD(aad(userId, ring.currentId));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([
    Buffer.from([VERSION, kid.length]),
    kid,
    nonce,
    cipher.getAuthTag(),
    body,
  ]);
};

// Throws on a wrong key, an unknown key id, a tampered blob or a blob that
// belongs to another user.
export const decryptPassportNumber = (
  blob: Buffer,
  userId: string,
  ring: PassportKeyring = defaultKeyring(),
): string => {
  if (blob.length < 2 || blob[0] !== VERSION) {
    throw new PassportKeyError("Unsupported passport blob.");
  }
  const kidLength = blob[1]!;
  const nonceStart = 2 + kidLength;
  const tagStart = nonceStart + NONCE_BYTES;
  const bodyStart = tagStart + TAG_BYTES;
  if (blob.length < bodyStart) {
    throw new PassportKeyError("Truncated passport blob.");
  }
  const kid = blob.subarray(2, nonceStart).toString("utf8");
  const key = ring.keys.get(kid);
  if (key?.length !== 32) {
    throw new PassportKeyError(`No key for key id "${kid}".`);
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    blob.subarray(nonceStart, tagStart),
  );
  decipher.setAAD(aad(userId, kid));
  decipher.setAuthTag(blob.subarray(tagStart, bodyStart));
  return Buffer.concat([
    decipher.update(blob.subarray(bodyStart)),
    decipher.final(),
  ]).toString("utf8");
};

export const keyIdOf = (blob: Buffer): string | null =>
  blob.length >= 2 && blob[0] === VERSION
    ? blob.subarray(2, 2 + blob[1]!).toString("utf8")
    : null;

export const passportLast4 = (plain: string): string => plain.slice(-4);

// What a write stores for a (trimmed) passport number. An empty string clears.
export const passportColumns = (plain: string, userId: string) => {
  const value = plain.trim();
  if (!value) {
    return {
      passportNumber: null,
      passportNumberEnc: null,
      passportNumberLast4: null,
    };
  }
  return {
    passportNumber: null,
    passportNumberEnc: encryptPassportNumber(value, userId),
    passportNumberLast4: passportLast4(value),
  };
};

interface ProfileWithPassport {
  passportNumber?: string | null;
  passportNumberEnc?: Buffer | null;
  passportNumberLast4?: string | null;
}

// Replaces the three passport columns by the two fields every response may
// carry. During the migration window a row can still hold only the legacy
// plaintext; its last four digits are derived here, the value is dropped.
export const publicPassportFields = <T extends ProfileWithPassport>(
  profile: T,
) => {
  const { passportNumber, passportNumberEnc, passportNumberLast4, ...rest } =
    profile;
  const set = Boolean(passportNumberEnc) || Boolean(passportNumber);
  return {
    ...rest,
    passportNumberLast4:
      passportNumberLast4 ??
      (passportNumber ? passportLast4(passportNumber) : null),
    passportNumberSet: set,
  };
};

// For a user row with an optional studentProfile relation.
export const withPublicPassport = <
  U extends { studentProfile?: ProfileWithPassport | null },
>(
  user: U,
) =>
  user.studentProfile
    ? { ...user, studentProfile: publicPassportFields(user.studentProfile) }
    : user;
