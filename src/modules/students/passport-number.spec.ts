// AKK-809: the full passport number leaves the server only through
// GET /students/:id/passport-number. Every other JSON response carries
// passportNumberLast4 and passportNumberSet; the reveal endpoint is limited
// to the student themself and the assigned consultant and leaves an audit line.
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
import { encryptPassportNumber } from "../../lib/passport-number.js";
import { logger } from "../../lib/logger.js";

const { app } = await import("../../app.js");
const server = listen(app);

const NUMBER = "U12345678";
const enc = encryptPassportNumber(NUMBER, ids.student);

// Raw rows as the database returns them: every passport column present.
const rawProfile = {
  id: "p-1",
  userId: ids.student,
  nationality: "TR",
  passportNumber: NUMBER,
  passportNumberEnc: enc,
  passportNumberLast4: "5678",
};
const rawStudent = {
  id: ids.student,
  role: "student",
  status: "active",
  studentProfile: rawProfile,
};

// The guard: no response body may carry the number, the blob or a
// `passportNumber` / `passportNumberEnc` key.
const expectMasked = (body: unknown) => {
  const json = JSON.stringify(body);
  expect(json).not.toContain(NUMBER);
  expect(json).not.toContain(enc.toString("base64"));
  expect(json).not.toMatch(/"passportNumber"/);
  expect(json).not.toMatch(/"passportNumberEnc"/);
  expect(json).toContain('"passportNumberLast4":"5678"');
  expect(json).toContain('"passportNumberSet":true');
};

// The request logger writes through the same logger; only audit lines count.
const auditCalls = (info: { mock: { calls: unknown[][] } }) =>
  info.mock.calls.filter(
    ([fields]) => (fields as { audit?: string } | undefined)?.audit,
  );

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.restoreAllMocks();
});

describe("passport number is masked in every JSON response", () => {
  it("GET /students (admin list)", async () => {
    signInAs("admin");
    fakeDb.queue([rawStudent], 1);
    const res = await request(server).get("/api/v1/students");
    expect(res.status).toBe(200);
    expectMasked(res.body);
  });

  it("GET /students/:id (admin)", async () => {
    signInAs("admin");
    fakeDb.queue(rawStudent);
    const res = await request(server).get(`/api/v1/students/${ids.student}`);
    expectMasked(res.body);
  });

  it("GET /students/:id (consultant)", async () => {
    signInAs("consultant");
    fakeDb.queue(rawStudent);
    const res = await request(server).get(`/api/v1/students/${ids.student}`);
    expectMasked(res.body);
  });

  it("GET /me (student), also with only the legacy plaintext column", async () => {
    signInAs("student");
    fakeDb.queue(rawStudent);
    const res = await request(server).get("/api/v1/me");
    expectMasked(res.body);

    fakeDb.reset();
    fakeDb.queue({
      ...rawStudent,
      studentProfile: {
        ...rawProfile,
        passportNumberEnc: null,
        passportNumberLast4: null,
      },
    });
    const legacy = await request(server).get("/api/v1/me");
    expectMasked(legacy.body);
  });

  it("PATCH /me stores ciphertext + last4, clears the plaintext, returns masked", async () => {
    signInAs("student");
    fakeDb.on(/^select/, rawStudent);
    const res = await request(server)
      .patch("/api/v1/me")
      .send({ studentProfile: { passportNumber: ` ${NUMBER} ` } });

    expect(res.status).toBe(200);
    expectMasked(res.body);
    const update = fakeDb.writes.find((q) =>
      q.sql.includes("student_profiles"),
    )!;
    expect(update.sql).toMatch(/"passport_number_enc"/);
    expect(update.params).not.toContain(NUMBER);
    expect(update.params).toContain("5678");
    expect(update.params.some((p) => Buffer.isBuffer(p))).toBe(true);
  });

  it("POST /onboarding writes ciphertext and returns masked", async () => {
    signInAs("student");
    fakeDb.on(/^insert into "student_profiles"/, [rawProfile]);
    const res = await request(server)
      .post("/api/v1/onboarding")
      .send({
        nationality: "TR",
        passportNumber: NUMBER,
        currentEducationLevel: "bachelor",
        targetEducationLevel: "master",
        countryOfResidence: "TR",
        isDataProcessingAccepted: true,
        privacyNotice: {
          version: "2026-12-06",
          locale: "de",
          url: "https://agentur.example/datenschutz",
        },
      });

    expect(res.status).toBe(201);
    expectMasked(res.body);
    const insert = fakeDb.find(/^insert into "student_profiles"/)[0]!;
    expect(insert.params).not.toContain(NUMBER);
    expect(insert.params).toContain("5678");
  });
});

describe("the number never comes back in validation errors", () => {
  it("PATCH /me with a too long number does not echo it", async () => {
    signInAs("student");
    const long = `SECRET${"9".repeat(60)}`;
    const res = await request(server)
      .patch("/api/v1/me")
      .send({ studentProfile: { passportNumber: long } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("POST /onboarding with a too long number does not echo it", async () => {
    signInAs("student");
    const long = `SECRET${"9".repeat(60)}`;
    const res = await request(server)
      .post("/api/v1/onboarding")
      .send({ nationality: "TR", passportNumber: long });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
  });
});

describe("GET /api/v1/students/:id/passport-number", () => {
  const url = (id: string = ids.student) =>
    `/api/v1/students/${id}/passport-number`;

  it("401 without a session, 400 on a bad id", async () => {
    expect((await request(server).get(url())).status).toBe(401);
    signInAs("student");
    expect((await request(server).get(url("nope"))).status).toBe(400);
  });

  it("the student reads their own number, no-store, with an audit line", async () => {
    signInAs("student");
    const info = vi.spyOn(logger, "info");
    fakeDb.queue([{ enc, legacy: null }]);

    const res = await request(server).get(url());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ passportNumber: NUMBER });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(auditCalls(info)).toHaveLength(1);
    const [fields] = auditCalls(info)[0]!;
    expect(fields).toMatchObject({
      audit: "passport_number_revealed",
      actorId: ids.student,
      actorRole: "student",
      studentId: ids.student,
      at: expect.any(String),
    });
    expect(JSON.stringify(auditCalls(info))).not.toContain(NUMBER);
  });

  it("the assigned consultant can reveal; the lookup is scoped to the assignment", async () => {
    signInAs("consultant");
    fakeDb.queue([{ id: "a-1" }], [{ enc, legacy: null }]);

    const res = await request(server).get(url());

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ passportNumber: NUMBER });
    const [assignment] = fakeDb.queries;
    expect(assignment!.sql).toMatch(/"consultant_assignments"/);
    expect(assignment!.sql).toMatch(/"deleted_at" is null/);
    expect(assignment!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student]),
    );
  });

  it("a consultant that is not assigned gets 404 and no audit line", async () => {
    signInAs("consultant", { id: ids.otherConsultant });
    const info = vi.spyOn(logger, "info");
    const res = await request(server).get(url());
    expect(res.status).toBe(404);
    expect(auditCalls(info)).toHaveLength(0);
    expect(fakeDb.queries).toHaveLength(1);
  });

  it("another student gets 404 without any database read", async () => {
    signInAs("student", { id: ids.otherStudent });
    const info = vi.spyOn(logger, "info");
    const res = await request(server).get(url());
    expect(res.status).toBe(404);
    expect(fakeDb.queries).toHaveLength(0);
    expect(auditCalls(info)).toHaveLength(0);
  });

  it("writes the audit row before answering, without the number", async () => {
    signInAs("student");
    fakeDb.queue([{ enc, legacy: null }]);

    const res = await request(server).get(url()).set("X-Request-Id", "req-123");

    expect(res.status).toBe(200);
    const insert = fakeDb.find(/^insert into "passport_number_reveals"/)[0]!;
    expect(insert.params).toEqual(
      expect.arrayContaining([ids.student, "student", "req-123"]),
    );
    expect(JSON.stringify(insert.params)).not.toContain(NUMBER);
  });

  it("reveals nothing when the audit row cannot be stored", async () => {
    signInAs("student");
    fakeDb
      .queue([{ enc, legacy: null }])
      .on(/^insert into "passport_number_reveals"/, new Error("db down"));

    const res = await request(server).get(url());

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(NUMBER);
  });

  it("no audit row for denied attempts", async () => {
    signInAs("student", { id: ids.otherStudent });
    await request(server).get(url());
    signInAs("admin");
    await request(server).get(url());
    expect(fakeDb.find(/passport_number_reveals/)).toHaveLength(0);
  });

  it("an admin gets 403", async () => {
    signInAs("admin");
    const res = await request(server).get(url());
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("returns null when no number is stored and the legacy value before the backfill", async () => {
    signInAs("student");
    fakeDb.queue([{ enc: null, legacy: null }]);
    expect((await request(server).get(url())).body).toEqual({
      passportNumber: null,
    });

    fakeDb.reset();
    fakeDb.queue([{ enc: null, legacy: NUMBER }]);
    expect((await request(server).get(url())).body).toEqual({
      passportNumber: NUMBER,
    });
  });

  it("404 when the student has no profile", async () => {
    signInAs("student");
    const res = await request(server).get(url());
    expect(res.status).toBe(404);
  });
});
