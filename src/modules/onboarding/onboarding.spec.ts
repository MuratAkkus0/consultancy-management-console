// Onboarding: a student submits their profile once. Checks the role guard,
// validation, that the profile/languages/countries rows are written for the
// caller's own user id, and the FK/unique error mapping.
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
import { createHash } from "node:crypto";

const { app } = await import("../../app.js");
const server = listen(app);

const languageId = "00000000-0000-4000-8000-0000000000a1";
const countryId = "00000000-0000-4000-8000-0000000000b1";
const profileId = "00000000-0000-4000-8000-0000000000f1";

const minimal = {
  nationality: "TR",
  currentEducationLevel: "bachelor",
  targetEducationLevel: "master",
  countryOfResidence: "TR",
  isDataProcessingAccepted: true,
  privacyNotice: {
    version: "2026-12-06",
    locale: "de",
    url: "https://agentur.example/datenschutz",
  },
};

const expectedHash = createHash("sha256")
  .update("2026-12-06\nde\nhttps://agentur.example/datenschutz")
  .digest("hex");

const profile = { id: profileId, userId: ids.student, nationality: "TR" };

const pgError = (code: string) =>
  new Error("Failed query", {
    cause: Object.assign(new Error("pg"), { code }),
  });

beforeEach(() => {
  fakeDb.reset();
  signOut();
});

const post = (body: unknown) =>
  request(server)
    .post("/api/v1/onboarding")
    .send(body as object);

describe("POST /api/v1/onboarding", () => {
  it("401 without a session", async () => {
    const res = await post(minimal);
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await post(minimal);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an inactive student", async () => {
    signInAs("student", { status: "inactive" });
    const res = await post(minimal);
    expect(res.status).toBe(403);
  });

  it.each([
    ["missing data-processing consent", { isDataProcessingAccepted: false }],
    ["gpa above 4", { gpa: 4.5 }],
    ["unknown education level", { currentEducationLevel: "kindergarten" }],
    [
      "duplicate language",
      {
        languages: [
          { languageId, level: "B2" },
          { languageId, level: "C1" },
        ],
      },
    ],
    ["duplicate country", { targetCountries: [{ countryId }, { countryId }] }],
    ["non-uuid languageId", { languages: [{ languageId: "x", level: "B2" }] }],
    ["missing privacy-notice acknowledgement", { privacyNotice: undefined }],
    [
      "unknown privacy-notice version",
      { privacyNotice: { ...minimal.privacyNotice, version: "2099-01-01" } },
    ],
    [
      "unknown privacy-notice locale",
      { privacyNotice: { ...minimal.privacyNotice, locale: "fr" } },
    ],
    [
      "non-https privacy-notice URL",
      {
        privacyNotice: {
          ...minimal.privacyNotice,
          url: "http://agentur.example/datenschutz",
        },
      },
    ],
    [
      "javascript: privacy-notice URL",
      {
        privacyNotice: { ...minimal.privacyNotice, url: "javascript:alert(1)" },
      },
    ],
  ])("400 on %s", async (_label, over) => {
    signInAs("student");
    const res = await post({ ...minimal, ...over });
    expect(res.status).toBe(400);
    expect(res.body.issues).toBeInstanceOf(Array);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("creates only the profile and the acknowledgement record, for the caller's own id, when no languages/countries are given", async () => {
    signInAs("student");
    fakeDb.queue([profile]);

    const res = await post({ ...minimal, userId: ids.otherStudent });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      ...profile,
      passportNumberLast4: null,
      passportNumberSet: false,
    });
    expect(fakeDb.writes).toHaveLength(2);
    const [insert] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "student_profiles"/);
    // A userId in the body is stripped; the session user is used.
    expect(insert!.params).toContain(ids.student);
    expect(insert!.params).not.toContain(ids.otherStudent);
    expect(insert!.params).toEqual(
      expect.arrayContaining(["TR", "bachelor", "master", true]),
    );
  });

  it("writes exactly one user_consents row: data_processing, version, content hash, IP/UA left NULL", async () => {
    signInAs("student");
    fakeDb.queue([profile]);

    const res = await post(minimal);

    expect(res.status).toBe(201);
    const consents = fakeDb.find(/^insert into "user_consents"/);
    expect(consents).toHaveLength(1);
    const [consent] = consents;
    // ip_address and user_agent get no value (Postgres NULL).
    expect(consent!.sql).toMatch(
      /values \(default, \$1, \$2, \$3, \$4, default, default, default, default\)/,
    );
    expect(consent!.params).toEqual([
      ids.student,
      "data_processing",
      "2026-12-06",
      expectedHash,
    ]);
    // The ack fields are not columns of student_profiles.
    const [profileInsert] = fakeDb.writes;
    expect(profileInsert!.params).not.toContain(
      "https://agentur.example/datenschutz",
    );
  });

  it("hashes locale and URL into content_hash", async () => {
    signInAs("student");
    fakeDb.queue([profile]);

    await post({
      ...minimal,
      privacyNotice: { ...minimal.privacyNotice, locale: "tr" },
    });

    const [consent] = fakeDb.find(/^insert into "user_consents"/);
    expect(consent!.params[3]).toMatch(/^[0-9a-f]{64}$/);
    expect(consent!.params[3]).not.toBe(expectedHash);
  });

  it("stores the gpa as a string and writes languages and target countries for the new profile", async () => {
    signInAs("student");
    fakeDb.queue([profile]);

    const res = await post({
      ...minimal,
      gpa: "3.5",
      languages: [{ languageId, level: "B2", certificates: ["IELTS"] }],
      targetCountries: [{ countryId, priority: 1, notes: "first choice" }],
    });

    expect(res.status).toBe(201);
    const [profileInsert, langInsert, countryInsert] = fakeDb.writes;
    expect(profileInsert!.params).toContain("3.5");
    expect(langInsert!.sql).toMatch(/^insert into "student_languages"/);
    expect(langInsert!.params).toEqual(
      expect.arrayContaining([profileId, languageId, "B2"]),
    );
    expect(countryInsert!.sql).toMatch(
      /^insert into "student_target_countries"/,
    );
    expect(countryInsert!.params).toEqual(
      expect.arrayContaining([profileId, countryId, 1, "first choice"]),
    );
  });

  it("422 when a language or country id does not exist (FK violation)", async () => {
    signInAs("student");
    fakeDb.queue([profile], pgError("23503"));

    const res = await post({
      ...minimal,
      languages: [{ languageId, level: "B2" }],
    });

    expect(res.status).toBe(422);
    expect(res.body.error).toBe("Invalid language or country.");
  });

  it("409 when the student already has a profile (unique violation)", async () => {
    signInAs("student");
    fakeDb.queue(pgError("23505"));

    const res = await post(minimal);

    expect(res.status).toBe(409);
    // The profile insert fails first: no acknowledgement record is written.
    expect(fakeDb.writes).toHaveLength(1);
    expect(fakeDb.find(/user_consents/)).toHaveLength(0);
  });

  it("500 when the insert returns no row", async () => {
    signInAs("student");
    fakeDb.queue([]);

    const res = await post(minimal);

    expect(res.status).toBe(500);
    expect(fakeDb.writes).toHaveLength(1);
  });

  it("controller maps a raw unique violation escaping the service to 409", async () => {
    // The service already maps 23505 itself; this guards the controller's own
    // fallback in case the service ever rethrows the raw pg error.
    const { onboardingService } = await import("./onboarding.service.js");
    const spy = vi
      .spyOn(onboardingService, "create")
      .mockRejectedValueOnce(pgError("23505"));
    signInAs("student");

    const res = await post(minimal);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "An onboarding profile already exists for this user.",
    );
    expect(spy).toHaveBeenCalledWith(ids.student, expect.any(Object));
    spy.mockRestore();
  });

  it("500 on an unexpected DB error, without leaking it", async () => {
    signInAs("student");
    fakeDb.queue(new Error("deadlock: secret"));

    const res = await post(minimal);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("secret");
  });
});
