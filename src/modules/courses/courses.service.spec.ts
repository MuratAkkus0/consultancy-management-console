// coursesService.listForStudent backs the student's own /me view; it is
// exercised here directly since the route lives in another module.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

import { fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";

const { coursesService } = await import("./courses.service.js");

beforeEach(() => {
  fakeDb.reset();
});

describe("listForStudent", () => {
  it("only returns live courses the student is actively enrolled in", async () => {
    fakeDb.queue([{ id: ids.entity, courseName: "German A1" }], 1);

    const result = await coursesService.listForStudent(2, 10, ids.student);

    expect(result).toEqual({
      data: [{ id: ids.entity, courseName: "German A1" }],
      total: 1,
    });
    const [list, count] = fakeDb.queries;
    // enrollment subquery scoped to the student, ignoring removed enrollments
    expect(list!.sql).toMatch(
      /"id" in \(select "course_id" from "student_courses" where \("student_courses"\."student_id" = \$\d+ and "student_courses"\."deleted_at" is null\)\)/,
    );
    expect(list!.params).toEqual(expect.arrayContaining([ids.student, 10, 10]));
    // consultant-only notes are never selected for a student
    expect(list!.sql).not.toMatch(/consultant_notes/);
    expect(count!.params).toEqual([ids.student]);
  });
});
