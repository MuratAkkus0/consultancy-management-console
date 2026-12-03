// Service functions of the applications module that are reached from other
// modules (the student's /me view and the assignments handover), exercised
// directly against the SQL-recording fake database.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

import { db, fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";
import { applicationsService } from "./applications.service.js";

beforeEach(() => {
  fakeDb.reset();
});

describe("applicationsService.listForStudent", () => {
  it("scopes to the student, hides consultantNotes and paginates", async () => {
    const row = { id: ids.entity, studentId: ids.student, title: "MSc" };
    fakeDb.queue([row], 4);

    const result = await applicationsService.listForStudent(ids.student, {
      page: 2,
      limit: 3,
    });

    expect(result).toEqual({ data: [row], total: 4 });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).not.toMatch(/"consultant_notes"/);
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.params).toEqual(expect.arrayContaining([ids.student, 3, 3]));
    expect(count!.params).toEqual([ids.student]);
  });

  it("adds the status filter when given", async () => {
    fakeDb.queue([], 0);

    await applicationsService.listForStudent(ids.student, {
      page: 1,
      limit: 20,
      status: "rejected",
    });

    expect(fakeDb.queries[1]!.params).toEqual([ids.student, "rejected"]);
  });
});

describe("applicationsService.reassignAllForStudent", () => {
  it("moves the student's live applications to the new consultant", async () => {
    fakeDb.queue([{ id: "a1" }, { id: "a2" }]);

    const moved = await applicationsService.reassignAllForStudent(
      ids.student,
      ids.otherConsultant,
    );

    expect(moved).toEqual([{ id: "a1" }, { id: "a2" }]);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "applications" set "consultant_id"/);
    expect(update!.sql).toMatch(/where \("applications"."student_id" = \$3/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.sql).toMatch(/returning "id"$/);
    expect(update!.params[0]).toBe(ids.otherConsultant);
    expect(update!.params[2]).toBe(ids.student);
  });

  it("runs on the executor it is given (the caller's transaction)", async () => {
    await db.transaction(async (tx) => {
      const spy = vi.spyOn(tx, "update");
      await applicationsService.reassignAllForStudent(
        ids.student,
        ids.consultant,
        tx,
      );
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(fakeDb.writes).toHaveLength(1);
  });
});
