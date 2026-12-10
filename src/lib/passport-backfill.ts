// Encrypts the legacy plaintext passport numbers in batches (AKK-809).
//
// Safe to run any number of times: only rows that still have plaintext and no
// ciphertext are touched, and the plaintext column is left in place so the
// change can be rolled back. It is dropped by a second, separate migration
// once `verify` reports zero pending and zero mismatches in production.
// Reports counts only, never a value.
import { and, asc, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { db as defaultDb } from "../db/db.js";
import { studentProfilesTable as t } from "../db/schema/student_profiles.js";
import {
  decryptPassportNumber,
  encryptPassportNumber,
  passportLast4,
} from "./passport-number.js";

type Db = typeof defaultDb;

export interface BackfillResult {
  encrypted: number;
  skipped: number;
}

export const backfillPassportNumbers = async ({
  batchSize = 200,
  dryRun = false,
  db = defaultDb,
}: {
  batchSize?: number;
  dryRun?: boolean;
  db?: Db;
} = {}): Promise<BackfillResult> => {
  const result: BackfillResult = { encrypted: 0, skipped: 0 };
  let cursor = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    const rows = await db
      .select({ id: t.id, userId: t.userId, plain: t.passportNumber })
      .from(t)
      .where(
        and(
          isNotNull(t.passportNumber),
          ne(t.passportNumber, ""),
          isNull(t.passportNumberEnc),
          gt(t.id, cursor),
        ),
      )
      .orderBy(asc(t.id))
      .limit(batchSize);
    if (rows.length === 0) break;

    for (const row of rows) {
      const plain = row.plain?.trim();
      if (!plain) {
        result.skipped += 1;
      } else if (!dryRun) {
        await db
          .update(t)
          .set({
            passportNumberEnc: encryptPassportNumber(plain, row.userId),
            passportNumberLast4: passportLast4(plain),
          })
          // Re-check in the UPDATE: a concurrent write that already stored a
          // ciphertext wins.
          .where(and(sql`${t.id} = ${row.id}`, isNull(t.passportNumberEnc)));
        result.encrypted += 1;
      } else {
        result.encrypted += 1;
      }
    }
    cursor = rows[rows.length - 1]!.id;
  }
  return result;
};

export interface VerifyResult {
  checked: number;
  pending: number;
  mismatched: number;
  undecryptable: number;
}

// Every ciphertext must decrypt; where plaintext is still present it must
// match; no row may still wait for encryption. All zero (except `checked`)
// means the plaintext column can be dropped.
export const verifyPassportBackfill = async ({
  batchSize = 200,
  db = defaultDb,
}: { batchSize?: number; db?: Db } = {}): Promise<VerifyResult> => {
  const result: VerifyResult = {
    checked: 0,
    pending: 0,
    mismatched: 0,
    undecryptable: 0,
  };
  let cursor = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    const rows = await db
      .select({
        id: t.id,
        userId: t.userId,
        plain: t.passportNumber,
        enc: t.passportNumberEnc,
        last4: t.passportNumberLast4,
      })
      .from(t)
      .where(
        and(
          gt(t.id, cursor),
          sql`(${t.passportNumberEnc} is not null or (${t.passportNumber} is not null and ${t.passportNumber} <> ''))`,
        ),
      )
      .orderBy(asc(t.id))
      .limit(batchSize);
    if (rows.length === 0) break;

    for (const row of rows) {
      if (!row.enc) {
        // Whitespace-only plaintext holds no number; nothing to encrypt.
        if (row.plain?.trim()) {
          result.checked += 1;
          result.pending += 1;
        }
        continue;
      }
      result.checked += 1;
      try {
        const decrypted = decryptPassportNumber(row.enc, row.userId);
        if (
          (row.plain && row.plain.trim() !== decrypted) ||
          row.last4 !== passportLast4(decrypted)
        ) {
          result.mismatched += 1;
        }
      } catch {
        result.undecryptable += 1;
      }
    }
    cursor = rows[rows.length - 1]!.id;
  }
  return result;
};

// Final step before the plaintext column is dropped (Aegis addendum): clear
// it, but only for rows whose ciphertext decrypts to exactly that plaintext.
// Irreversible: take the verification and a fresh backup first.
export const clearVerifiedPlaintext = async ({
  db = defaultDb,
}: { db?: Db } = {}): Promise<{ cleared: number }> => {
  const check = await verifyPassportBackfill({ db });
  if (check.pending || check.mismatched || check.undecryptable) {
    throw new Error(
      "Passport backfill is not clean; plaintext was not cleared.",
    );
  }
  const cleared = await db
    .update(t)
    .set({ passportNumber: null })
    .where(and(isNotNull(t.passportNumber), isNotNull(t.passportNumberEnc)))
    .returning({ id: t.id });
  return { cleared: cleared.length };
};
