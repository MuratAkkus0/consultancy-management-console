// Retention admin API and the students case endpoints: role guards,
// validation and the shape of what is written.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const settingsRow = {
  id: true,
  documentsAfterCaseClosedDays: 90,
  accountDataAfterCaseClosedDays: 180,
  inactivityMonths: 24,
  firstRunAt: null,
  updatedBy: null,
  updatedAt: new Date("2026-06-01T00:00:00Z"),
};
const SETTINGS = /^select "id", "documents_after_case_closed_days"/;
const base = "/api/v1/admin/retention";

beforeEach(() => {
  fakeDb.reset();
  signOut();
});

describe.each([
  ["get", `${base}/settings`],
  ["put", `${base}/settings`],
  ["get", `${base}/upcoming`],
  ["get", `${base}/status`],
] as const)("%s %s", (method, path) => {
  it("needs a session", async () => {
    expect((await request(server)[method](path)).status).toBe(401);
  });
  it.each(["consultant", "student"] as const)(
    "is closed to a %s",
    async (role) => {
      signInAs(role);
      expect((await request(server)[method](path)).status).toBe(403);
      expect(fakeDb.writes).toHaveLength(0);
    },
  );
});

describe("admin retention API", () => {
  it("GET settings", async () => {
    signInAs("admin");
    fakeDb.on(SETTINGS, [settingsRow]);
    const res = await request(server).get(`${base}/settings`);
    expect(res.status).toBe(200);
    expect(res.body.documentsAfterCaseClosedDays).toBe(90);
  });

  it("PUT settings rejects out-of-range values and unknown keys", async () => {
    signInAs("admin");
    for (const body of [
      { documentsAfterCaseClosedDays: 29 },
      { documentsAfterCaseClosedDays: 731 },
      { accountDataAfterCaseClosedDays: 3651 },
      { inactivityMonths: 5 },
      { documentsAfterCaseClosedDays: "90" },
      { somethingElse: 1 },
    ]) {
      const res = await request(server).put(`${base}/settings`).send(body);
      expect(res.status).toBe(400);
    }
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("PUT settings: disabling without confirmation is a 409, with it a 200", async () => {
    signInAs("admin");
    fakeDb.on(SETTINGS, [settingsRow]);
    const refused = await request(server)
      .put(`${base}/settings`)
      .send({ documentsAfterCaseClosedDays: null });
    expect(refused.status).toBe(409);

    fakeDb.on(/^update "retention_settings"/, [
      { ...settingsRow, documentsAfterCaseClosedDays: null },
    ]);
    const ok = await request(server)
      .put(`${base}/settings`)
      .send({ documentsAfterCaseClosedDays: null, confirmDisable: true });
    expect(ok.status).toBe(200);
    expect(ok.body.documentsAfterCaseClosedDays).toBeNull();
  });

  it("GET upcoming and status", async () => {
    signInAs("admin");
    fakeDb.on(SETTINGS, [settingsRow]);
    fakeDb.on(/case when "student_profiles"/, []);
    fakeDb.on(/from "retention_events"/, [
      { id: "e", at: new Date(), payload: { dryRun: true } },
    ]);
    expect((await request(server).get(`${base}/upcoming`)).body).toEqual({
      data: [],
    });
    const status = await request(server).get(`${base}/status`);
    expect(status.status).toBe(200);
    expect(status.body.runs).toHaveLength(1);
  });

  it("errors go to the error handler", async () => {
    signInAs("admin");
    fakeDb.on(SETTINGS, new Error("db down"));
    for (const path of ["settings", "upcoming", "status"]) {
      expect((await request(server).get(`${base}/${path}`)).status).toBe(500);
    }
    expect(
      (
        await request(server)
          .put(`${base}/settings`)
          .send({ inactivityMonths: 12 })
      ).status,
    ).toBe(500);
  });
});

describe("students case endpoints", () => {
  const target = `/api/v1/students/${ids.student}`;
  const profile = {
    studentId: ids.student,
    caseClosedAt: null,
    caseClosedBy: null,
    retentionHoldUntil: null,
    documentsPurgedAt: null,
  };
  const assignment = /from "consultant_assignments"/;
  const lookup = /from "student_profiles" inner join "users"/;

  it.each(["close-case", "reopen-case", "keep-open"] as const)(
    "%s is closed to a student and anonymous callers",
    async (action) => {
      expect((await request(server).post(`${target}/${action}`)).status).toBe(
        401,
      );
      signInAs("student");
      expect((await request(server).post(`${target}/${action}`)).status).toBe(
        403,
      );
    },
  );

  it("a consultant who is not assigned gets a 404", async () => {
    signInAs("consultant");
    fakeDb.on(assignment, []);
    const res = await request(server).post(`${target}/close-case`);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("an unknown or erased student is a 404 for an admin", async () => {
    signInAs("admin");
    fakeDb.on(lookup, []);
    expect((await request(server).post(`${target}/close-case`)).status).toBe(
      404,
    );
  });

  it("the assigned consultant closes the case; the closer is recorded", async () => {
    signInAs("consultant");
    fakeDb.on(assignment, [{ id: "a" }]);
    fakeDb.on(lookup, [profile]);
    const closed = {
      ...profile,
      caseClosedAt: new Date(),
      caseClosedBy: ids.consultant,
    };
    fakeDb.on(/^update "student_profiles"/, [closed]);
    const res = await request(server).post(`${target}/close-case`);
    expect(res.status).toBe(200);
    expect(res.body.caseClosedBy).toBe(ids.consultant);
    const update = fakeDb.writes.find((q) =>
      q.sql.startsWith('update "student_profiles"'),
    )!;
    expect(update.sql).toMatch(/"case_closed_at" is null/);
  });

  it("closing a closed case changes nothing", async () => {
    signInAs("admin");
    fakeDb.on(lookup, [{ ...profile, caseClosedAt: new Date() }]);
    const res = await request(server).post(`${target}/close-case`);
    expect(res.status).toBe(200);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("a lost race on close returns the current state", async () => {
    signInAs("admin");
    fakeDb.once(lookup, [profile]);
    fakeDb.on(lookup, [{ ...profile, caseClosedAt: new Date() }]);
    fakeDb.on(/^update "student_profiles"/, []);
    const res = await request(server).post(`${target}/close-case`);
    expect(res.status).toBe(200);
    expect(res.body.caseClosedAt).not.toBeNull();
  });

  it("reopen: clears the marker, counts as activity", async () => {
    signInAs("admin");
    fakeDb.on(lookup, [{ ...profile, caseClosedAt: new Date() }]);
    fakeDb.on(/^update "student_profiles"/, [profile]);
    const res = await request(server).post(`${target}/reopen-case`);
    expect(res.status).toBe(200);
    const update = fakeDb.writes.find((q) =>
      q.sql.startsWith('update "student_profiles"'),
    )!;
    expect(update.sql).toMatch(/"kept_open_at"/);
    expect(update.sql).toMatch(/"documents_purged_at" is null/);
  });

  it("reopen of an open case is a no-op", async () => {
    signInAs("admin");
    fakeDb.on(lookup, [profile]);
    expect((await request(server).post(`${target}/reopen-case`)).status).toBe(
      200,
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("reopen after the documents were purged is a 409", async () => {
    signInAs("admin");
    fakeDb.on(lookup, [
      { ...profile, caseClosedAt: new Date(), documentsPurgedAt: new Date() },
    ]);
    expect((await request(server).post(`${target}/reopen-case`)).status).toBe(
      409,
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("reopen that loses to a purge is a 409", async () => {
    signInAs("admin");
    fakeDb.on(lookup, [{ ...profile, caseClosedAt: new Date() }]);
    fakeDb.on(/^update "student_profiles"/, []);
    expect((await request(server).post(`${target}/reopen-case`)).status).toBe(
      409,
    );
  });

  it("keep-open", async () => {
    signInAs("consultant");
    fakeDb.on(assignment, [{ id: "a" }]);
    fakeDb.on(lookup, [profile]);
    fakeDb.on(/^update "student_profiles"/, [profile]);
    const res = await request(server).post(`${target}/keep-open`);
    expect(res.status).toBe(200);
    // Nothing returned (already closed): the current state comes back.
    fakeDb.on(/^update "student_profiles"/, []);
    expect((await request(server).post(`${target}/keep-open`)).status).toBe(
      200,
    );
  });

  it("retention hold: admin only, validated, set and lifted", async () => {
    signInAs("consultant");
    expect(
      (
        await request(server)
          .put(`${target}/retention-hold`)
          .send({ until: null })
      ).status,
    ).toBe(403);

    signInAs("admin");
    expect(
      (
        await request(server)
          .put(`${target}/retention-hold`)
          .send({ until: "tomorrow" })
      ).status,
    ).toBe(400);

    fakeDb.on(lookup, [profile]);
    fakeDb.on(/^update "student_profiles"/, [profile]);
    const until = "2027-01-01T00:00:00.000Z";
    expect(
      (await request(server).put(`${target}/retention-hold`).send({ until }))
        .status,
    ).toBe(200);
    const set = fakeDb.writes.find((q) =>
      q.sql.startsWith('update "student_profiles"'),
    )!;
    expect(set.params[0]).toEqual(until);
    expect(
      (
        await request(server)
          .put(`${target}/retention-hold`)
          .send({ until: null })
      ).status,
    ).toBe(200);
  });

  it("errors reach the error handler", async () => {
    signInAs("admin");
    fakeDb.on(lookup, new Error("db down"));
    for (const action of ["close-case", "reopen-case", "keep-open"]) {
      expect((await request(server).post(`${target}/${action}`)).status).toBe(
        500,
      );
    }
    expect(
      (
        await request(server)
          .put(`${target}/retention-hold`)
          .send({ until: null })
      ).status,
    ).toBe(500);
  });
});
