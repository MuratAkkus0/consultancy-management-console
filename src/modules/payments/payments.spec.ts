// Payments API (admin-only): role guards, the status/paidAt coupling on create
// and edit, sorting/filters, revenue aggregation and the push notifications.
// The database is the SQL-recording fake (src/test/fake-db.ts).
import request from "supertest";
import type * as PushNotifications from "../notifications/push.notifications.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);
vi.mock("../notifications/push.notifications.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PushNotifications>()),
  notifyPaymentCreated: vi.fn(),
  notifyPaymentUpdated: vi.fn(),
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import {
  notifyPaymentCreated,
  notifyPaymentUpdated,
} from "../notifications/push.notifications.js";
import { paymentsService } from "./payments.service.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const BASE = "/api/v1/payments";
const payId = ids.entity;
const byId = `${BASE}/${payId}`;

const payment = {
  id: payId,
  studentId: ids.student,
  amount: "100.00",
  currency: "EUR",
  status: "pending",
  paidAt: null,
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

const routes = [
  ["post", BASE],
  ["get", BASE],
  ["get", `${BASE}/revenue`],
  ["get", byId],
  ["patch", byId],
  ["delete", byId],
] as const;

describe("admin-only guards", () => {
  it.each(routes)("%s %s: 401 without a session", async (method, path) => {
    const res = await request(server)[method](path).send({ amount: 1 });
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(
    routes.flatMap(([m, p]) =>
      ["consultant", "student"].map((role) => [m, p, role] as const),
    ),
  )("%s %s: 403 for %s", async (method, path, role) => {
    signInAs(role);
    const body = { studentId: ids.student, amount: 1 };
    const res = await request(server)[method](path).send(body);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an inactive admin", async () => {
    signInAs("admin", { status: "inactive" });
    const res = await request(server).get(BASE);
    expect(res.status).toBe(403);
  });
});

describe("POST /api/v1/payments", () => {
  // The insert binds values in column order; find them by value.
  const insertOf = () => fakeDb.find(/^insert into "payments"/)[0]!;

  it.each([
    ["missing studentId", { amount: 10 }],
    ["zero amount", { studentId: ids.student, amount: 0 }],
    ["amount above cap", { studentId: ids.student, amount: 100_000_000 }],
    ["amount as string", { studentId: ids.student, amount: "10" }],
    [
      "2-letter currency",
      { studentId: ids.student, amount: 1, currency: "EU" },
    ],
    ["unknown method", { studentId: ids.student, amount: 1, method: "crypto" }],
    [
      "note too long",
      { studentId: ids.student, amount: 1, note: "x".repeat(1001) },
    ],
    ["invalid paidAt", { studentId: ids.student, amount: 1, paidAt: "nope" }],
  ])("400 on %s", async (_label, body) => {
    signInAs("admin");
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 for a pending payment that carries a paidAt", async () => {
    signInAs("admin");
    const res = await request(server).post(BASE).send({
      studentId: ids.student,
      amount: 10,
      status: "pending",
      paidAt: "2026-05-01T10:00:00Z",
    });
    expect(res.status).toBe(400);
    expect(res.body.issues[0]).toMatchObject({
      path: ["paidAt"],
      message: "A pending payment cannot have a paidAt date.",
    });
  });

  it("404 when the student is not an active student", async () => {
    signInAs("admin");
    const res = await request(server)
      .post(BASE)
      .send({ studentId: ids.student, amount: 10 });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    const [lookup] = fakeDb.queries;
    expect(lookup!.params).toEqual(
      expect.arrayContaining([ids.student, "student", "active"]),
    );
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyPaymentCreated).not.toHaveBeenCalled();
  });

  it("defaults to pending without a paidAt and records the admin", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.student }, [payment]);

    const res = await request(server)
      .post(BASE)
      .send({ studentId: ids.student, amount: 99.999, currency: " eur " });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(payment);
    const insert = insertOf();
    expect(insert.params).toEqual(
      expect.arrayContaining([
        ids.student,
        "100.00",
        "EUR",
        "pending",
        ids.admin,
      ]),
    );
    expect(insert.params.some((p) => p instanceof Date)).toBe(false);
    expect(notifyPaymentCreated).toHaveBeenCalledWith(payment);
  });

  it("a paidAt implies status=paid", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.student }, [{ ...payment, status: "paid" }]);

    const res = await request(server).post(BASE).send({
      studentId: ids.student,
      amount: 10,
      paidAt: "2026-05-01T10:00:00Z",
    });

    expect(res.status).toBe(201);
    const params = insertOf().params;
    expect(params).toContain("paid");
    expect(
      params.some(
        (p) =>
          (p instanceof Date ? p.toISOString() : p) ===
          "2026-05-01T10:00:00.000Z",
      ),
    ).toBe(true);
  });

  it("status=paid without a paidAt is stamped with the current time", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.student }, [{ ...payment, status: "paid" }]);
    const before = Date.now();

    const res = await request(server)
      .post(BASE)
      .send({ studentId: ids.student, amount: 10, status: "paid" });

    expect(res.status).toBe(201);
    const params = insertOf().params;
    expect(params).toContain("paid");
    // The driver may receive a Date or its ISO string.
    const stamp = params
      .map((p) => (p instanceof Date ? p.toISOString() : p))
      .find((p) => typeof p === "string" && /^\d{4}-\d\d-\d\dT/.test(p));
    expect(stamp).toBeDefined();
    const ts = Date.parse(String(stamp));
    expect(ts).toBeGreaterThanOrEqual(before - 1000);
    expect(ts).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

describe("GET /api/v1/payments", () => {
  it.each([
    ["bad sortBy", "sortBy=studentId"],
    ["bad order", "order=up"],
    ["non-uuid studentId", "studentId=1"],
    ["limit 0", "limit=0"],
  ])("400 on %s", async (_label, qs) => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}?${qs}`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("lists live payments sorted by paidAt desc by default", async () => {
    signInAs("admin");
    fakeDb.queue([payment], 1);

    const res = await request(server).get(BASE);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [payment],
      pagination: { page: 1, limit: 20, total: 1 },
    });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.sql).toMatch(
      /order by "paymentsTable"."paid_at" desc, "paymentsTable"."id" desc/,
    );
    expect(count!.params).toEqual([]);
  });

  it("filters by student and sorts ascending by amount", async () => {
    signInAs("admin");
    fakeDb.queue([], 0);

    const res = await request(server).get(
      `${BASE}?studentId=${ids.student}&sortBy=amount&order=asc&page=2&limit=5`,
    );

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 2, limit: 5, total: 0 });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(
      /order by "paymentsTable"."amount" asc, "paymentsTable"."id" desc/,
    );
    expect(list!.params).toEqual(expect.arrayContaining([ids.student, 5, 5]));
    expect(count!.params).toEqual([ids.student]);
  });

  it("surfaces a database error as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"), 0);
    const res = await request(server).get(BASE);
    expect(res.status).toBe(500);
  });
});

describe("GET /api/v1/payments/revenue", () => {
  it.each([
    ["unknown period", "period=week"],
    ["year below range", "year=1999"],
    ["non-integer year", "year=2025.5"],
  ])("400 on %s", async (_label, qs) => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/revenue?${qs}`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("groups paid, live payments by month by default", async () => {
    signInAs("admin");
    fakeDb.queue([
      { period: "2026-01", total: "150.50", count: 2 },
      { period: "2026-02", total: "0", count: 0 },
    ]);

    const res = await request(server).get(`${BASE}/revenue`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      period: "month",
      data: [
        { period: "2026-01", total: 150.5, count: 2 },
        { period: "2026-02", total: 0, count: 0 },
      ],
    });
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/date_trunc\(\$\d+, "payments"."paid_at"\)/);
    expect(q!.sql).toMatch(/"payments"."deleted_at" is null/);
    expect(q!.sql).toMatch(/group by/);
    expect(q!.sql).not.toMatch(/extract\(year/);
    expect(q!.params).toEqual(
      expect.arrayContaining(["month", "YYYY-MM", "paid"]),
    );
  });

  it("groups by year and filters to a single year", async () => {
    signInAs("admin");
    fakeDb.queue([{ period: "2025", total: "10", count: 1 }]);

    const res = await request(server).get(
      `${BASE}/revenue?period=year&year=2025`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      period: "year",
      data: [{ period: "2025", total: 10, count: 1 }],
    });
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/extract\(year from "payments"."paid_at"\) = \$/);
    expect(q!.params).toEqual(
      expect.arrayContaining(["year", "YYYY", "paid", 2025]),
    );
  });

  it("surfaces a database error as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"));
    const res = await request(server).get(`${BASE}/revenue`);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });

  it("is not shadowed by the /:id route", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/revenue`);
    expect(res.status).toBe(200);
    expect(fakeDb.find(/from "payments"/)).toHaveLength(1);
  });
});

describe("GET /api/v1/payments/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/abc`);
    expect(res.status).toBe(400);
  });

  it("returns a live payment with its student", async () => {
    signInAs("admin");
    fakeDb.queue({ ...payment, student: { id: ids.student } });

    const res = await request(server).get(byId);

    expect(res.status).toBe(200);
    expect(res.body.student).toEqual({ id: ids.student });
    const [q] = fakeDb.queries;
    expect(q!.params).toContain(payId);
    expect(q!.sql).toMatch(/"deleted_at" is null/);
  });

  it("404 for an unknown or deleted payment", async () => {
    signInAs("admin");
    const res = await request(server).get(byId);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Payment not found.");
  });
});

describe("PATCH /api/v1/payments/:id", () => {
  const updateOf = () => fakeDb.writes[0]!;

  it("400 on an empty body", async () => {
    signInAs("admin");
    const res = await request(server).patch(byId).send({});
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).patch(`${BASE}/1`).send({ note: "x" });
    expect(res.status).toBe(400);
  });

  it("400 for pending with a paidAt", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(byId)
      .send({ status: "pending", paidAt: "2026-01-01" });
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 for an unknown payment, without notifying", async () => {
    signInAs("admin");
    const res = await request(server).patch(byId).send({ note: "x" });
    expect(res.status).toBe(404);
    expect(notifyPaymentUpdated).not.toHaveBeenCalled();
  });

  it("a plain field edit leaves status/paidAt alone", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...payment, note: "fixed" }]);

    const res = await request(server).patch(byId).send({ note: " fixed " });

    expect(res.status).toBe(200);
    const update = updateOf();
    // Only note (+ updated_at) is set: status/paidAt are not touched.
    expect(update.sql).toMatch(
      /^update "payments" set "note" = \$1, "updated_at" = \$2 where/,
    );
    expect(update.sql).toMatch(/"deleted_at" is null/);
    expect(update.params).toEqual(expect.arrayContaining(["fixed", payId]));
    expect(notifyPaymentUpdated).toHaveBeenCalledWith(
      { ...payment, note: "fixed" },
      false,
    );
  });

  it("status=paid without a date stamps paidAt and notifies as paid", async () => {
    signInAs("admin");
    const paid = { ...payment, status: "paid" };
    fakeDb.queue([paid]);

    const res = await request(server).patch(byId).send({ status: "paid" });

    expect(res.status).toBe(200);
    const update = updateOf();
    expect(update.sql).toMatch(/"paid_at" = \$\d+/);
    expect(update.params).toContain("paid");
    expect(notifyPaymentUpdated).toHaveBeenCalledWith(paid, true);
  });

  it("status=paid keeps an explicit paidAt", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...payment, status: "paid" }]);

    await request(server)
      .patch(byId)
      .send({ status: "paid", paidAt: "2026-03-04T05:06:07Z" });

    const params = updateOf().params.map((p) =>
      p instanceof Date ? p.toISOString() : p,
    );
    expect(params).toEqual(
      expect.arrayContaining(["paid", "2026-03-04T05:06:07.000Z"]),
    );
  });

  it("status=pending clears paidAt", async () => {
    signInAs("admin");
    fakeDb.queue([payment]);

    await request(server).patch(byId).send({ status: "pending" });

    const update = updateOf();
    expect(update.sql).toMatch(/"paid_at" = \$\d+/);
    expect(update.params).toEqual(expect.arrayContaining(["pending", null]));
    expect(notifyPaymentUpdated).toHaveBeenCalledWith(payment, false);
  });

  it("a paidAt alone implies paid", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...payment, status: "paid" }]);

    await request(server).patch(byId).send({ paidAt: "2026-03-04T05:06:07Z" });

    expect(updateOf().params).toContain("paid");
    expect(vi.mocked(notifyPaymentUpdated).mock.calls[0]![1]).toBe(true);
  });

  it("paidAt=null alone implies pending", async () => {
    signInAs("admin");
    fakeDb.queue([payment]);

    await request(server).patch(byId).send({ paidAt: null });

    expect(updateOf().params).toEqual(
      expect.arrayContaining([null, "pending"]),
    );
    expect(vi.mocked(notifyPaymentUpdated).mock.calls[0]![1]).toBe(false);
  });
});

describe("DELETE /api/v1/payments/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${BASE}/1`);
    expect(res.status).toBe(400);
  });

  it("soft-deletes a live payment", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...payment, deletedAt: "2026-01-01T00:00:00.000Z" }]);

    const res = await request(server).delete(byId);

    expect(res.status).toBe(200);
    expect(res.body.deletedAt).toBeTruthy();
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "payments" set .*"deleted_at" = \$/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toContain(payId);
  });

  it("404 for an unknown or already deleted payment", async () => {
    signInAs("admin");
    const res = await request(server).delete(byId);
    expect(res.status).toBe(404);
  });
});

// Reached from the student's /me/payments route.
describe("paymentsService.listForStudent", () => {
  it("scopes to the student and hides internal columns", async () => {
    fakeDb.queue([payment], 1);

    const result = await paymentsService.listForStudent(ids.student, {
      page: 1,
      limit: 10,
      sortBy: "createdAt",
      order: "asc",
    });

    expect(result).toEqual({ data: [payment], total: 1 });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).not.toMatch(/"recorded_by_id"|"note"/);
    expect(list!.sql).toMatch(/order by "paymentsTable"."created_at" asc/);
    // First page: limit bound, no offset.
    expect(list!.params).toEqual([ids.student, 10]);
    expect(count!.params).toEqual([ids.student]);
  });

  it("sorts descending when asked", async () => {
    await paymentsService.listForStudent(ids.student, {
      page: 1,
      limit: 10,
      sortBy: "status",
      order: "desc",
    });
    expect(fakeDb.queries[0]!.sql).toMatch(
      /order by "paymentsTable"."status" desc/,
    );
  });
});
