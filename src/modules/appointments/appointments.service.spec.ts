// Service functions that other modules call directly (the student's own
// /me view and the assignments module's consultant handover).
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

import { fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";

const { appointmentsService } = await import("./appointments.service.js");

const FUTURE =
  /^select "id", "scheduled_at", "duration_minutes" from "appointments"/;
const OVERLAP = /^select "id" from "appointments"/;

beforeEach(() => {
  fakeDb.reset();
});

describe("listForStudent", () => {
  it("is scoped to the student and applies the date range", async () => {
    fakeDb.queue([{ id: ids.entity }], 3);

    const result = await appointmentsService.listForStudent(ids.student, {
      page: 3,
      limit: 10,
      from: new Date("2026-01-01T00:00:00Z"),
      to: new Date("2026-02-01T00:00:00Z"),
    });

    expect(result).toEqual({ data: [{ id: ids.entity }], total: 3 });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.params).toEqual(expect.arrayContaining([ids.student, 10, 20]));
    expect(count!.params).toEqual([
      ids.student,
      "2026-01-01T00:00:00.000Z",
      "2026-02-01T00:00:00.000Z",
    ]);
  });

  it("without a range filters only by student", async () => {
    fakeDb.queue([], 0);

    const result = await appointmentsService.listForStudent(ids.student, {
      page: 1,
      limit: 20,
    });

    expect(result).toEqual({ data: [], total: 0 });
    expect(fakeDb.queries[1]!.params).toEqual([ids.student]);
  });
});

describe("reassignFutureForStudent", () => {
  const at = (iso: string) => new Date(iso);

  it("transfers conflict-free future appointments and cancels clashing ones", async () => {
    fakeDb.once(FUTURE, [
      {
        id: "a1",
        scheduledAt: at("2030-01-01T10:00:00Z"),
        durationMinutes: 30,
      },
      {
        id: "a2",
        scheduledAt: at("2030-01-02T10:00:00Z"),
        durationMinutes: 60,
      },
    ]);
    // a1 is free on the new consultant's calendar, a2 clashes.
    fakeDb.once(OVERLAP, []).once(OVERLAP, [{ id: "busy" }]);

    const result = await appointmentsService.reassignFutureForStudent(
      ids.student,
      ids.otherConsultant,
    );

    expect(result).toEqual({ transferred: 1, cancelled: 1 });
    const future = fakeDb.find(FUTURE)[0]!;
    expect(future.params[0]).toBe(ids.student);
    expect(future.sql).toMatch(/"scheduled_at" >= \$2/);

    const overlaps = fakeDb.find(OVERLAP);
    expect(overlaps).toHaveLength(2);
    for (const q of overlaps) expect(q.params[0]).toBe(ids.otherConsultant);
    expect(overlaps[1]!.params).toContain("2030-01-02T11:00:00.000Z");

    const [transfer, cancel] = fakeDb.writes;
    expect(transfer!.sql).toMatch(/set "consultant_id" = \$1/);
    expect(transfer!.params).toEqual(
      expect.arrayContaining([ids.otherConsultant, "a1"]),
    );
    expect(transfer!.params).not.toContain("a2");
    expect(cancel!.sql).toMatch(/"deleted_at" = \$/);
    expect(cancel!.params).toContain("a2");
    expect(cancel!.params).not.toContain("a1");
  });

  it("writes nothing when the student has no future appointments", async () => {
    const result = await appointmentsService.reassignFutureForStudent(
      ids.student,
      ids.otherConsultant,
    );

    expect(result).toEqual({ transferred: 0, cancelled: 0 });
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("only cancels when every future appointment clashes", async () => {
    fakeDb.once(FUTURE, [
      {
        id: "a1",
        scheduledAt: at("2030-01-01T10:00:00Z"),
        durationMinutes: 30,
      },
    ]);
    fakeDb.once(OVERLAP, [{ id: "busy" }]);

    const result = await appointmentsService.reassignFutureForStudent(
      ids.student,
      ids.otherConsultant,
    );

    expect(result).toEqual({ transferred: 0, cancelled: 1 });
    expect(fakeDb.writes).toHaveLength(1);
    expect(fakeDb.writes[0]!.params).not.toContain(ids.otherConsultant);
  });
});
