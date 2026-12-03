// Assignment service functions reached from the /me routes (student feedback,
// consultant notes, "my consultant", "my students"), exercised directly
// against the SQL-recording fake database to pin their ownership scoping.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

import { fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";
import { assignmentsService } from "./assignments.service.js";

const assignment = {
  id: ids.entity,
  consultantId: ids.consultant,
  studentId: ids.student,
};

beforeEach(() => {
  fakeDb.reset();
});

describe("editFeedbackForStudent", () => {
  it("updates only the student's live assignment", async () => {
    fakeDb.queue([{ ...assignment, studentFeedback: "great" }]);

    const result = await assignmentsService.editFeedbackForStudent(
      ids.student,
      { studentFeedback: "great" },
    );

    expect(result.studentFeedback).toBe("great");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "consultant_assignments" set/);
    expect(update!.sql).toMatch(/"student_feedback" = \$1/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["great", ids.student]),
    );
  });

  it("404 when the student has no live assignment", async () => {
    await expect(
      assignmentsService.editFeedbackForStudent(ids.student, {
        studentFeedback: "x",
      }),
    ).rejects.toMatchObject({ status: 404, message: "Assignment not found." });
  });
});

describe("editNotesForConsultant", () => {
  it("appends notes only on the consultant's own assignment for that student", async () => {
    fakeDb.queue([{ ...assignment, consultantNotes: ["a", "b"] }]);

    await assignmentsService.editNotesForConsultant(
      ids.consultant,
      ids.student,
      { consultantNotes: ["b"] },
    );

    const [update] = fakeDb.writes;
    // Appends to the array instead of overwriting it.
    expect(update!.sql).toMatch(
      /"consultant_notes" = "consultant_assignments"."consultant_notes" \|\| \$\d+::text\[\]/,
    );
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining([["b"], ids.student, ids.consultant]),
    );
  });

  it("404 when the student is not assigned to this consultant", async () => {
    await expect(
      assignmentsService.editNotesForConsultant(
        ids.otherConsultant,
        ids.student,
        { consultantNotes: ["x"] },
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(fakeDb.writes[0]!.params).toContain(ids.otherConsultant);
  });
});

describe("getConsultantForStudent", () => {
  it("returns the live assignment of an active consultant", async () => {
    const row = { ...assignment, consultant: { id: ids.consultant } };
    fakeDb.queue(row);

    const result = await assignmentsService.getConsultantForStudent(
      ids.student,
    );

    expect(result).toEqual(row);
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(q!.sql).toMatch(/"consultant_id" in \(select "id" from "users"/);
    expect(q!.params).toEqual(expect.arrayContaining([ids.student, "active"]));
    // Only public identity columns of the consultant.
    expect(q!.sql).not.toMatch(/"email"/);
  });

  it("returns undefined when the student has no consultant", async () => {
    await expect(
      assignmentsService.getConsultantForStudent(ids.student),
    ).resolves.toBeUndefined();
  });
});

describe("getStudentsForConsultant", () => {
  it("lists the consultant's active students with pagination", async () => {
    fakeDb.queue([assignment], 11);

    const result = await assignmentsService.getStudentsForConsultant(
      ids.consultant,
      3,
      5,
    );

    expect(result).toEqual({ data: [assignment], total: 11 });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"student_id" in \(select "id" from "users"/);
    expect(list!.params).toEqual(
      expect.arrayContaining([ids.consultant, "active", 5, 10]),
    );
    expect(count!.params).toEqual([ids.consultant, "active"]);
  });
});
