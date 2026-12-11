// Shared service helpers: pg error classification, role assertion, and the
// account erasure / closure transactions. The DB is the SQL-recording fake, so
// the tests assert what each statement touches and with which params.
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../db/db.js", async () =>
  (await import("../test/fake-db.js")).fakeDbModule(),
);

// The ledger file is covered by erasure-ledger.spec.ts and the db spec; here
// only the call and its place in the transaction matter.
const ledger = vi.hoisted(() => ({
  appendErasure: vi.fn((_entry: unknown) => Promise.resolve(true)),
}));
vi.mock("./erasure-ledger.js", () => ledger);

const health = vi.hoisted(() => ({ revoked: false }));
vi.mock("./storage.js", () => ({
  storageHealth: { isRevoked: () => health.revoked },
}));

import { fakeDb, type RecordedQuery } from "../test/fake-db.js";
import type { User } from "../db/types.js";

// Column -> bound value of an UPDATE's SET clause, e.g. { phone: null }.
const setValues = (q: RecordedQuery): Record<string, unknown> => {
  const clause = /\bset (.*?) where /.exec(q.sql)?.[1] ?? "";
  return Object.fromEntries<unknown>(
    [...clause.matchAll(/"(\w+)" = \$(\d+)/g)].map(
      ([, col, n]) => [String(col), q.params[Number(n) - 1]] as const,
    ),
  );
};

const {
  addS3DocumentsToDeletionQueue,
  anonymizeUser,
  anonymizeUserInTx,
  assertUserWithRole,
  isForeignKeyViolation,
  isUniqueViolation,
  purgeStudentDocumentsInTx,
  softDeleteUser,
} = await import("./service-helpers.js");

const userId = "00000000-0000-4000-8000-000000000005";

beforeEach(() => {
  fakeDb.reset();
  ledger.appendErasure.mockReset();
  ledger.appendErasure.mockResolvedValue(true);
  health.revoked = false;
});

describe("isUniqueViolation / isForeignKeyViolation", () => {
  it("matches the pg code on the error itself", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(isForeignKeyViolation({ code: "23503" })).toBe(true);
  });

  it("does not confuse the two codes", () => {
    expect(isUniqueViolation({ code: "23503" })).toBe(false);
    expect(isForeignKeyViolation({ code: "23505" })).toBe(false);
  });

  it("walks a nested cause chain (DrizzleQueryError -> pg error)", () => {
    const pg = Object.assign(new Error("dup"), { code: "23505" });
    const wrapped = new Error("Failed query", {
      cause: new Error("mid", { cause: pg }),
    });
    expect(isUniqueViolation(wrapped)).toBe(true);
    expect(isForeignKeyViolation(wrapped)).toBe(false);
  });

  it.each([null, undefined, "23505", 23505, new Error("plain"), {}])(
    "returns false for %j",
    (value) => {
      expect(isUniqueViolation(value)).toBe(false);
      expect(isForeignKeyViolation(value)).toBe(false);
    },
  );

  it("stops at a non-object cause", () => {
    expect(isUniqueViolation({ code: "x", cause: "23505" })).toBe(false);
  });
});

describe("assertUserWithRole", () => {
  const user = { id: userId, role: "student" } as User;

  it("returns the user when the role matches", () => {
    expect(assertUserWithRole(user, "student")).toBe(user);
  });

  it("throws 404 when the role differs", () => {
    expect(() => assertUserWithRole(user, "consultant")).toThrow(
      expect.objectContaining({ status: 404, message: "User not found." }),
    );
  });

  it("throws 404 when there is no user", () => {
    expect(() => assertUserWithRole(undefined, "admin")).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });
});

describe("addS3DocumentsToDeletionQueue", () => {
  it("does nothing for an empty key list", async () => {
    await addS3DocumentsToDeletionQueue([]);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("inserts one queue row per key in a single statement", async () => {
    await addS3DocumentsToDeletionQueue(["a/1.pdf", "b/2.pdf"]);

    expect(fakeDb.queries).toHaveLength(1);
    const [insert] = fakeDb.queries;
    expect(insert!.sql).toMatch(/^insert into "s3_deletion_queues"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining(["a/1.pdf", "b/2.pdf"]),
    );
  });
});

const userRow = (role: string, status = "deleted") => ({
  id: userId,
  role,
  status,
});

describe("anonymizeUser", () => {
  it("throws 404 and writes nothing else when no matching live user exists", async () => {
    fakeDb.queue([]);

    await expect(anonymizeUser(userId, "student")).rejects.toMatchObject({
      status: 404,
    });

    expect(fakeDb.queries).toHaveLength(1);
    const [update] = fakeDb.queries;
    expect(update!.sql).toMatch(/^update "users"/);
  });

  it("scrubs PII on the user row, scoped to id + role and skipping deleted users", async () => {
    fakeDb.queue([userRow("student")]);

    await anonymizeUser(userId, "student");

    const [update] = fakeDb.queries;
    expect(update!.sql).toMatch(/^update "users" set/);
    expect(setValues(update!)).toEqual({
      name: "Deleted User",
      first_name: "Deleted",
      last_name: "User",
      email: `deleted+${userId}@deleted.invalid`,
      email_verified: false,
      phone: null,
      image: null,
      birth_date: null,
      birth_place: null,
      gender: null,
      timezone: null,
      status: "deleted",
      updated_at: expect.any(String),
    });
    expect(update!.sql).toMatch(
      /where \("users"\."id" = \$\d+ and "users"\."role" = \$\d+ and "users"\."status" <> \$\d+\)/,
    );
    expect(update!.params.slice(-3)).toEqual([userId, "student", "deleted"]);
  });

  it("removes credentials, sessions, push subscriptions and documents of that user", async () => {
    fakeDb.queue([userRow("student")]);

    await anonymizeUser(userId, "student");

    for (const table of [
      "accounts",
      "sessions",
      "push_subscriptions",
      "user_consents",
      "documents",
    ]) {
      const [del] = fakeDb.find(new RegExp(`^delete from "${table}"`));
      expect(del, table).toBeDefined();
      expect(del!.params).toEqual([userId]);
    }
  });

  it("queues the deleted documents' S3 keys for deletion", async () => {
    fakeDb
      .queue([userRow("student")])
      .on(/^delete from "documents"/, [
        { documentKey: "students/x/a.pdf" },
        { documentKey: "students/x/b.pdf" },
      ]);

    await anonymizeUser(userId, "student");

    const [insert] = fakeDb.find(/^insert into "s3_deletion_queues"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining(["students/x/a.pdf", "students/x/b.pdf"]),
    );
  });

  it("does not touch the S3 queue when the user had no documents", async () => {
    fakeDb.queue([userRow("student")]);
    await anonymizeUser(userId, "student");
    expect(fakeDb.find(/s3_deletion_queues/)).toHaveLength(0);
  });

  it("deletes the student profile for a student", async () => {
    fakeDb.queue([userRow("student")]);

    await anonymizeUser(userId, "student");

    const [del] = fakeDb.find(/^delete from "student_profiles"/);
    expect(del!.params).toEqual([userId]);
    expect(fakeDb.find(/consultant_profiles/)).toHaveLength(0);
  });

  it("deletes the consultant profile (not a student profile) for a consultant", async () => {
    fakeDb.queue([userRow("consultant")]);

    const result = await anonymizeUser(userId, "consultant");

    expect(result).toEqual(userRow("consultant"));
    const [update] = fakeDb.queries;
    expect(update!.params).toContain("consultant");
    const [del] = fakeDb.find(/^delete from "consultant_profiles"/);
    expect(del!.params).toEqual([userId]);
    expect(fakeDb.find(/student_profiles/)).toHaveLength(0);
  });

  it("touches no profile table for an admin", async () => {
    fakeDb.queue([userRow("admin")]);

    await anonymizeUser(userId, "admin");

    expect(fakeDb.find(/student_profiles|consultant_profiles/)).toHaveLength(0);
    expect(fakeDb.find(/^delete from "sessions"/)).toHaveLength(1);
  });
});

describe("anonymizeUser: erasure ledger (AKK-542)", () => {
  it("appends exactly userId + role after every erasure statement, inside the transaction", async () => {
    let statementsBeforeAppend = -1;
    ledger.appendErasure.mockImplementation(() => {
      statementsBeforeAppend = fakeDb.queries.length;
      return Promise.resolve(true);
    });
    fakeDb
      .queue([userRow("student")])
      .on(/^delete from "documents"/, [{ documentKey: "students/x/a.pdf" }]);

    await anonymizeUser(userId, "student");

    expect(ledger.appendErasure).toHaveBeenCalledOnce();
    expect(ledger.appendErasure).toHaveBeenCalledWith({
      userId,
      role: "student",
      storageDeletionPending: false,
    });
    // Nothing runs after the append except the commit.
    expect(statementsBeforeAppend).toBe(fakeDb.queries.length);
  });

  it("marks the ledger line 'storage deletion pending' when storage is revoked and bytes are queued (AKK-820)", async () => {
    health.revoked = true;
    fakeDb
      .queue([userRow("student")])
      .on(/^delete from "documents"/, [{ documentKey: "students/x/a.pdf" }]);

    await anonymizeUser(userId, "student");

    // DB rows are deleted as usual and the queue entries are inserted (kept).
    expect(fakeDb.find(/^delete from "documents"/)).toHaveLength(1);
    expect(fakeDb.find(/^insert into "s3_deletion_queues"/)).toHaveLength(1);
    expect(fakeDb.find(/^delete from "s3_deletion_queues"/)).toHaveLength(0);
    expect(ledger.appendErasure).toHaveBeenCalledWith({
      userId,
      role: "student",
      storageDeletionPending: true,
    });
  });

  it("writes no pending marker while revoked when the user had no documents", async () => {
    health.revoked = true;
    fakeDb.queue([userRow("student")]);

    await anonymizeUser(userId, "student");

    expect(ledger.appendErasure).toHaveBeenCalledWith({
      userId,
      role: "student",
      storageDeletionPending: false,
    });
  });

  it("fails closed: a failed append rejects the erasure with that error", async () => {
    const err = Object.assign(new Error("EROFS: read-only file system"), {
      code: "EROFS",
    });
    ledger.appendErasure.mockRejectedValue(err);
    fakeDb.queue([userRow("student")]);

    await expect(anonymizeUser(userId, "student")).rejects.toBe(err);
  });

  it("writes no ledger line when there is nothing to erase (404)", async () => {
    fakeDb.queue([]);

    await expect(anonymizeUser(userId, "student")).rejects.toMatchObject({
      status: 404,
    });
    expect(ledger.appendErasure).not.toHaveBeenCalled();
  });
});

describe("anonymizeUserInTx", () => {
  it("returns undefined for no matching live user and runs nothing else", async () => {
    fakeDb.queue([]);
    const { db } = await import("../db/db.js");

    await expect(anonymizeUserInTx(db, userId, "student")).resolves.toBe(
      undefined,
    );
    expect(fakeDb.queries).toHaveLength(1);
    expect(ledger.appendErasure).not.toHaveBeenCalled();
  });

  it("returns the scrubbed row and the number of queued S3 keys, without a ledger line", async () => {
    fakeDb
      .queue([userRow("student")])
      .on(/^delete from "documents"/, [
        { documentKey: "students/x/a.pdf" },
        { documentKey: "students/x/b.pdf" },
      ]);
    const { db } = await import("../db/db.js");

    await expect(anonymizeUserInTx(db, userId, "student")).resolves.toEqual({
      user: userRow("student"),
      queuedKeys: 2,
    });
    expect(ledger.appendErasure).not.toHaveBeenCalled();
  });
});

describe("purgeStudentDocumentsInTx (AKK-813)", () => {
  it("deletes the documents, queues keys with their bucket, marks the profile once", async () => {
    fakeDb.on(/^delete from "documents"/, [
      { documentKey: "students/x/a.pdf", bucket: null },
      { documentKey: "students/x/b.pdf", bucket: "firm-bucket" },
    ]);
    const { db } = await import("../db/db.js");

    await expect(purgeStudentDocumentsInTx(db, userId)).resolves.toEqual({
      queuedKeys: 2,
    });

    const queue = fakeDb.writes.find((q) =>
      q.sql.startsWith('insert into "s3_deletion_queues"'),
    )!;
    expect(queue.params).toEqual(
      expect.arrayContaining(["students/x/b.pdf", "firm-bucket"]),
    );
    const mark = fakeDb.writes.find((q) =>
      q.sql.startsWith('update "student_profiles"'),
    )!;
    expect(mark.sql).toMatch(/"documents_purged_at" = \$1/);
    expect(mark.sql).toMatch(/"documents_purged_at" is null/);
    expect(ledger.appendErasure).not.toHaveBeenCalled();
  });

  it("queues nothing when there are no documents", async () => {
    const { db } = await import("../db/db.js");
    await expect(purgeStudentDocumentsInTx(db, userId)).resolves.toEqual({
      queuedKeys: 0,
    });
    expect(
      fakeDb.writes.some((q) => q.sql.includes("s3_deletion_queues")),
    ).toBe(false);
  });
});

describe("student erasure removes the records beyond documents and profile (AKK-813)", () => {
  const touched = () =>
    fakeDb.writes.map((q) => /^(?:delete from|update) "(\w+)"/.exec(q.sql)![1]);

  it("scrubs conversations, applications, appointments, assignments, courses, requirements and payment notes", async () => {
    fakeDb.queue([userRow("student")]);
    const { db } = await import("../db/db.js");

    await anonymizeUserInTx(db, userId, "student");

    expect(touched()).toEqual(
      expect.arrayContaining([
        "conversations",
        "applications",
        "appointments",
        "consultant_assignments",
        "student_courses",
        "student_required_documents",
        "payments",
        "student_profiles",
      ]),
    );
    const payments = fakeDb.writes.find((q) =>
      q.sql.startsWith('update "payments"'),
    )!;
    expect(setValues(payments)).toMatchObject({ note: null });
    // Payments are kept: never deleted.
    expect(
      fakeDb.writes.some((q) => q.sql.startsWith('delete from "payments"')),
    ).toBe(false);
  });

  it("does not touch a student's records when a consultant is erased", async () => {
    fakeDb.queue([userRow("consultant")]);
    const { db } = await import("../db/db.js");

    await anonymizeUserInTx(db, userId, "consultant");

    const names = touched();
    for (const t of ["conversations", "applications", "payments"]) {
      expect(names).not.toContain(t);
    }
  });
});

describe("softDeleteUser", () => {
  it("throws 404 when no matching open account exists", async () => {
    fakeDb.queue([]);

    await expect(softDeleteUser(userId, "student")).rejects.toMatchObject({
      status: 404,
    });
    expect(fakeDb.queries).toHaveLength(1);
  });

  it("only flips the status and excludes deleted and soft-deleted users", async () => {
    fakeDb.queue([userRow("student", "soft_deleted")]);

    await softDeleteUser(userId, "student");

    const [update] = fakeDb.queries;
    // Identity stays: nothing but the status is set on the user row.
    expect(setValues(update!)).toEqual({
      status: "soft_deleted",
      updated_at: expect.any(String),
    });
    expect(update!.params.slice(-4)).toEqual([
      userId,
      "student",
      "deleted",
      "soft_deleted",
    ]);
  });

  it("keeps the login account but drops sessions, push subscriptions and documents", async () => {
    fakeDb
      .queue([userRow("student", "soft_deleted")])
      .on(/^delete from "documents"/, [{ documentKey: "k1" }]);

    await softDeleteUser(userId, "student");

    expect(fakeDb.find(/"accounts"/)).toHaveLength(0);
    for (const table of ["sessions", "push_subscriptions", "documents"]) {
      const [del] = fakeDb.find(new RegExp(`^delete from "${table}"`));
      expect(del!.params).toEqual([userId]);
    }
    const [insert] = fakeDb.find(/^insert into "s3_deletion_queues"/);
    expect(insert!.params).toContain("k1");
  });

  it("soft-deletes the student profile and clears the passport number", async () => {
    const profile = { id: "p-1", userId, passportNumber: null };
    fakeDb
      .queue([userRow("student", "soft_deleted")])
      .on(/^update "student_profiles"/, [profile]);

    const result = await softDeleteUser(userId, "student");

    expect(result).toEqual({
      user: userRow("student", "soft_deleted"),
      profile,
    });
    const [update] = fakeDb.find(/^update "student_profiles"/);
    expect(setValues(update!)).toEqual({
      passport_number: null,
      passport_number_enc: null,
      passport_number_last4: null,
      deleted_at: expect.any(String),
      updated_at: expect.any(String),
    });
    expect(update!.params.at(-1)).toBe(userId);
    expect(fakeDb.find(/consultant_profiles/)).toHaveLength(0);
  });

  it("soft-deletes the consultant profile for a consultant", async () => {
    const profile = { id: "p-2", userId };
    fakeDb
      .queue([userRow("consultant", "soft_deleted")])
      .on(/^update "consultant_profiles"/, [profile]);

    const result = await softDeleteUser(userId, "consultant");

    expect(result.profile).toEqual(profile);
    const [update] = fakeDb.find(/^update "consultant_profiles"/);
    expect(setValues(update!)).toEqual({
      deleted_at: expect.any(String),
      updated_at: expect.any(String),
    });
    expect(update!.params.at(-1)).toBe(userId);
    expect(fakeDb.find(/student_profiles/)).toHaveLength(0);
  });

  it("returns no profile for an admin and touches no profile table", async () => {
    fakeDb.queue([userRow("admin", "soft_deleted")]);

    const result = await softDeleteUser(userId, "admin");

    expect(result.profile).toBeUndefined();
    expect(fakeDb.find(/student_profiles|consultant_profiles/)).toHaveLength(0);
  });
});
