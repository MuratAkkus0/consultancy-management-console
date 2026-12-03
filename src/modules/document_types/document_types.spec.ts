// Document types API (/api/v1/document-types): the list is open to every
// signed-in user, every write is admin-only. Database: SQL-recording fake.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

import { fakeDb } from "../../test/fake-db.js";
import { signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const BASE = "/api/v1/document-types";
const TYPE_ID = "00000000-0000-4000-8000-0000000000f1";

const type = (over: Record<string, unknown> = {}) => ({
  id: TYPE_ID,
  code: "passport",
  name: "Passport",
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  deletedAt: null,
  ...over,
});

beforeEach(() => {
  fakeDb.reset();
  signOut();
});

describe("GET /api/v1/document-types", () => {
  it("401 without a session", async () => {
    const res = await request(server).get(BASE);
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["student", "consultant", "admin"])(
    "lists the live vocabulary for a %s",
    async (role) => {
      signInAs(role);
      const rows = [{ id: TYPE_ID, code: "passport", name: "Passport" }];
      fakeDb.queue(rows);

      const res = await request(server).get(BASE);

      expect(res.status).toBe(200);
      expect(res.body).toEqual(rows);
      const [q] = fakeDb.queries;
      expect(q!.sql).toMatch(
        /where "documentTypesTable"\."deleted_at" is null/,
      );
      expect(q!.sql).toMatch(/order by "documentTypesTable"\."name" asc/);
    },
  );

  it("a database failure is a generic 500", async () => {
    signInAs("student");
    fakeDb.queue(new Error("connection lost"));

    const res = await request(server).get(BASE);

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
    expect(JSON.stringify(res.body)).not.toContain("connection lost");
  });
});

describe("POST /api/v1/document-types", () => {
  const create = (body: unknown) =>
    request(server)
      .post(BASE)
      .send(body as object);

  it("401 without a session", async () => {
    expect((await create({ code: "visa", name: "Visa" })).status).toBe(401);
  });

  it.each(["consultant", "student"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await create({ code: "visa", name: "Visa" });
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["an uppercase code", { code: "Visa", name: "Visa" }],
    ["a code starting with a digit", { code: "1visa", name: "Visa" }],
    ["a kebab-case code", { code: "language-cert", name: "Cert" }],
    ["an empty code", { code: "", name: "Visa" }],
    ["a code over 50 chars", { code: "a".repeat(51), name: "Visa" }],
    ["a blank name", { code: "visa", name: "  " }],
    ["a name over 100 chars", { code: "visa", name: "a".repeat(101) }],
    ["a missing name", { code: "visa" }],
  ])("400 on %s", async (_label, body) => {
    signInAs("admin");
    const res = await create(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("creates (or revives a retired) type", async () => {
    signInAs("admin");
    fakeDb.queue([type({ code: "language_certificate", name: "Cert" })]);

    const res = await create({
      code: " language_certificate ",
      name: " Cert ",
    });

    expect(res.status).toBe(201);
    expect(res.body.code).toBe("language_certificate");
    const [insert] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "document_types"/);
    // Only a soft-deleted row with the same code is revived.
    expect(insert!.sql).toMatch(
      /on conflict \("code"\) do update set .* where "document_types"\."deleted_at" is not null/,
    );
    expect(insert!.params).toEqual(
      expect.arrayContaining(["language_certificate", "Cert"]),
    );
  });

  it("409 when a live type already has the code", async () => {
    signInAs("admin");
    fakeDb.queue([]);

    const res = await create({ code: "passport", name: "Passport" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "A document type with this code already exists.",
    );
  });

  it("maps a unique violation to 409", async () => {
    signInAs("admin");
    fakeDb.queue(Object.assign(new Error("dup"), { code: "23505" }));

    const res = await create({ code: "passport", name: "Passport" });

    expect(res.status).toBe(409);
  });

  it("other database errors stay a 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("connection lost"));

    const res = await create({ code: "passport", name: "Passport" });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });
});

describe("PATCH /api/v1/document-types/:id", () => {
  const edit = (body: unknown, id = TYPE_ID) =>
    request(server)
      .patch(`${BASE}/${id}`)
      .send(body as object);

  it("401 without a session", async () => {
    expect((await edit({ name: "X" })).status).toBe(401);
  });

  it.each(["consultant", "student"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await edit({ name: "X" });
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await edit({ name: "X" }, "passport")).status).toBe(400);
  });

  it("400 on a blank name", async () => {
    signInAs("admin");
    expect((await edit({ name: "" })).status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("renames a live type and never touches the code", async () => {
    signInAs("admin");
    fakeDb.queue([type({ name: "Pasaport" })]);

    const res = await edit({ name: "Pasaport", code: "hijacked" });

    expect(res.status).toBe(200);
    expect(res.body.name).toBe("Pasaport");
    const [update] = fakeDb.writes;
    expect(update!.sql).not.toMatch(/"code" =/);
    expect(update!.sql).toMatch(/"document_types"\."deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["Pasaport", TYPE_ID]),
    );
    expect(update!.params).not.toContain("hijacked");
  });

  it("404 for an unknown or retired type", async () => {
    signInAs("admin");
    const res = await edit({ name: "X" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Document type not found.");
  });
});

describe("DELETE /api/v1/document-types/:id", () => {
  const remove = (id = TYPE_ID) => request(server).delete(`${BASE}/${id}`);

  it("401 without a session", async () => {
    expect((await remove()).status).toBe(401);
  });

  it.each(["consultant", "student"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await remove();
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await remove("x")).status).toBe(400);
  });

  it("soft-deletes a live type", async () => {
    signInAs("admin");
    fakeDb.queue([type({ deletedAt: new Date(1).toISOString() })]);

    const res = await remove();

    expect(res.status).toBe(200);
    expect(res.body.deletedAt).not.toBeNull();
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(
      /^update "document_types" set .*"deleted_at" = \$\d+/,
    );
    expect(update!.sql).not.toMatch(/^delete/);
    expect(update!.params).toContain(TYPE_ID);
  });

  it("404 for an unknown or already retired type", async () => {
    signInAs("admin");
    const res = await remove();
    expect(res.status).toBe(404);
  });
});
