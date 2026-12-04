// Site content API (AKK-322): authorization matrix, legal pages, the content
// permission endpoint, public endpoints hiding drafts, slug conflicts, image
// uploads and the media redirect. The database is the SQL-recording fake
// (src/test/fake-db.ts); S3 is mocked.
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { storageMock } = vi.hoisted(() => ({
  storageMock: {
    getUploadUrl: vi.fn(),
    getDownloadUrl: vi.fn(),
    headObject: vi.fn(),
  },
}));

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);
vi.mock("../../lib/storage.js", () => ({ storage: storageMock }));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const MGMT = "/api/v1/site-content";
const PUBLIC = "/api/v1/public";
const PERMISSION_QUERY = /from "consultant_profiles"/;

// The SET part of an update / upsert, without the RETURNING list.
const setClause = (sql: string) =>
  sql.slice(sql.search(/ set /), sql.search(/ returning /));

const uniqueViolation = () =>
  Object.assign(new Error("duplicate key"), { code: "23505" });

const page = (pageKey: string, locale = "tr", status = "draft") => ({
  id: ids.entity,
  pageKey,
  locale,
  content: { hero: { title: "Hi" } },
  status,
  updatedBy: ids.admin,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
});

const post = (over: Record<string, unknown> = {}) => ({
  id: ids.entity,
  locale: "tr",
  title: "Vize rehberi",
  slug: "vize-rehberi",
  excerpt: null,
  bodyMarkdown: "# Vize",
  coverImageKey: null,
  categoryId: null,
  authorId: null,
  status: "draft",
  publishedAt: null,
  metaTitle: null,
  metaDescription: null,
  createdBy: ids.admin,
  updatedBy: ids.admin,
  createdAt: "2026-12-04T00:00:00.000Z",
  updatedAt: "2026-12-04T00:00:00.000Z",
  ...over,
});

// Who is calling, and what the consultant_profiles lookup answers.
type Caller =
  | "anonymous"
  | "student"
  | "consultant-without-permission"
  | "consultant-with-permission"
  | "admin";

const actAs = (caller: Caller) => {
  if (caller === "anonymous") return signOut();
  if (caller === "student" || caller === "admin") return signInAs(caller);
  signInAs("consultant");
  fakeDb.on(PERMISSION_QUERY, [
    { canManageContent: caller === "consultant-with-permission" },
  ]);
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

// ------------------------------------------------------------------ matrix

describe("authorization matrix", () => {
  const actions = {
    page: () =>
      request(server)
        .put(`${MGMT}/pages/home/tr`)
        .send({ content: { hero: { title: "Hi" } } }),
    "legal page": () =>
      request(server)
        .put(`${MGMT}/pages/impressum/de`)
        .send({ content: { sections: [] } }),
    blog: () =>
      request(server)
        .post(`${MGMT}/blog/posts`)
        .send({ locale: "tr", title: "T", slug: "t", bodyMarkdown: "x" }),
    "permission endpoint": () =>
      request(server)
        .patch(`/api/v1/consultants/${ids.otherConsultant}/content-permission`)
        .send({ canManageContent: true }),
  } as const;

  const expected: Record<Caller, Record<keyof typeof actions, number>> = {
    anonymous: { page: 401, "legal page": 401, blog: 401, "permission endpoint": 401 },
    student: { page: 403, "legal page": 403, blog: 403, "permission endpoint": 403 },
    "consultant-without-permission": {
      page: 403,
      "legal page": 403,
      blog: 403,
      "permission endpoint": 403,
    },
    "consultant-with-permission": {
      page: 200,
      "legal page": 403,
      blog: 201,
      "permission endpoint": 403,
    },
    admin: { page: 200, "legal page": 200, blog: 201, "permission endpoint": 200 },
  };

  const cases = Object.entries(expected).flatMap(([caller, byAction]) =>
    Object.entries(byAction).map(
      ([action, status]) => [caller, action, status] as const,
    ),
  );

  it.each(cases)("%s × %s → %i", async (caller, action, status) => {
    actAs(caller as Caller);
    fakeDb.on(/^insert into "site_pages"/, [page("home")]);
    fakeDb.on(/^insert into "blog_posts"/, [post()]);
    fakeDb.on(/^update "consultant_profiles"/, [
      { userId: ids.otherConsultant, canManageContent: true },
    ]);

    const res = await actions[action as keyof typeof actions]();

    expect(res.status).toBe(status);
    if (status >= 400) {
      expect(fakeDb.writes).toHaveLength(0);
    }
  });

  it("reads the permission from the database on every request, so a revocation applies at once", async () => {
    signInAs("consultant");
    fakeDb.once(PERMISSION_QUERY, [{ canManageContent: true }]);
    fakeDb.once(PERMISSION_QUERY, [{ canManageContent: false }]);

    const first = await request(server).get(`${MGMT}/blog/categories`);
    const second = await request(server).get(`${MGMT}/blog/categories`);

    expect(first.status).toBe(200);
    expect(second.status).toBe(403);
    const lookups = fakeDb.find(PERMISSION_QUERY);
    expect(lookups).toHaveLength(2);
    // Scoped to the caller and to a live profile.
    expect(lookups[0]!.params).toContain(ids.consultant);
    expect(lookups[0]!.sql).toMatch(/"deleted_at" is null/);
  });

  it("a consultant without a profile row is refused", async () => {
    signInAs("consultant");
    const res = await request(server).get(`${MGMT}/pages`);
    expect(res.status).toBe(403);
  });

  it.each([
    ["get", `${MGMT}/pages/agb/tr`],
    ["post", `${MGMT}/pages/datenschutz/en/publish`],
    ["post", `${MGMT}/pages/impressum/de/unpublish`],
  ] as const)("a permitted consultant cannot %s legal page %s", async (method, path) => {
    actAs("consultant-with-permission");
    const res = await request(server)[method](path);
    expect(res.status).toBe(403);
    expect(fakeDb.find(/site_pages/)).toHaveLength(0);
  });

  it("the page list hides legal pages from a consultant but not from an admin", async () => {
    actAs("consultant-with-permission");
    await request(server).get(`${MGMT}/pages`);
    const [consultantList] = fakeDb.find(/from "site_pages"/);
    expect(consultantList!.sql).toMatch(/not in/);
    expect(consultantList!.params).toEqual(
      expect.arrayContaining(["impressum", "datenschutz", "agb"]),
    );

    fakeDb.reset();
    signInAs("admin");
    await request(server).get(`${MGMT}/pages`);
    const [adminList] = fakeDb.find(/from "site_pages"/);
    expect(adminList!.sql).not.toMatch(/not in/);
  });
});

// ------------------------------------------------------------------ permission endpoint

describe("PATCH /consultants/:id/content-permission", () => {
  const path = (id: string) => `/api/v1/consultants/${id}/content-permission`;

  it("a consultant cannot change their own permission", async () => {
    signInAs("consultant");
    const res = await request(server)
      .patch(path(ids.consultant))
      .send({ canManageContent: true });
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("nobody changes their own permissions, not even an admin", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(path(ids.admin))
      .send({ canManageContent: true });
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin grants and revokes; the update targets the live profile", async () => {
    signInAs("admin");
    fakeDb.on(/^update "consultant_profiles"/, [
      { userId: ids.otherConsultant, canManageContent: false },
    ]);

    const res = await request(server)
      .patch(path(ids.otherConsultant))
      .send({ canManageContent: false });

    expect(res.status).toBe(200);
    expect(res.body.canManageContent).toBe(false);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/set "can_manage_content" = \$1/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(expect.arrayContaining([false, ids.otherConsultant]));
  });

  it("404 when the user has no consultant profile", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(path(ids.student))
      .send({ canManageContent: true });
    expect(res.status).toBe(404);
  });

  it.each([{}, { canManageContent: "yes" }])("400 on body %j", async (body) => {
    signInAs("admin");
    const res = await request(server).patch(path(ids.otherConsultant)).send(body);
    expect(res.status).toBe(400);
  });
});

describe("canManageContent cannot be mass-assigned", () => {
  it("is dropped from the admin consultant update", async () => {
    signInAs("admin");
    fakeDb.once(/from "users"/, {
      id: ids.consultant,
      role: "consultant",
      status: "active",
      firstName: "C",
      lastName: "S",
      consultantProfile: null,
    });

    const res = await request(server)
      .patch(`/api/v1/consultants/${ids.consultant}`)
      .send({ consultantProfile: { bio: "Hi", canManageContent: true } });

    expect(res.status).toBe(200);
    const update = fakeDb.find(/^update "consultant_profiles"/)[0]!;
    expect(update.sql).not.toMatch(/can_manage_content/);
  });

  it("is dropped from a consultant's own profile update", async () => {
    signInAs("consultant");
    fakeDb.on(/from "users"/, {
      id: ids.consultant,
      role: "consultant",
      status: "active",
      consultantProfile: { canManageContent: false },
    });

    const res = await request(server)
      .patch("/api/v1/me")
      .send({ consultantProfile: { bio: "Hi", canManageContent: true } });

    expect(res.status).toBe(200);
    for (const write of fakeDb.writes) {
      expect(write.sql).not.toMatch(/can_manage_content/);
    }
  });
});

describe("GET /me exposes canManageContent", () => {
  it.each([
    ["admin", null, true],
    ["consultant", { canManageContent: true }, true],
    ["consultant", { canManageContent: false }, false],
    ["student", null, false],
  ] as const)("%s with profile %j → %s", async (role, consultantProfile, flag) => {
    const user = signInAs(role);
    fakeDb.on(/from "users"/, { ...user, consultantProfile });
    const res = await request(server).get("/api/v1/me");
    expect(res.status).toBe(200);
    expect(res.body.canManageContent).toBe(flag);
  });
});

// ------------------------------------------------------------------ pages

describe("management: pages", () => {
  beforeEach(() => signInAs("admin"));

  it("rejects an unknown page key or locale", async () => {
    for (const path of [`${MGMT}/pages/landing/tr`, `${MGMT}/pages/home/fr`]) {
      const res = await request(server).put(path).send({ content: {} });
      expect(res.status).toBe(400);
    }
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("rejects content that is not an object", async () => {
    const res = await request(server)
      .put(`${MGMT}/pages/home/tr`)
      .send({ content: ["a"] });
    expect(res.status).toBe(400);
  });

  it("PUT upserts on (page_key, locale) and keeps the status when none is sent", async () => {
    fakeDb.on(/^insert into "site_pages"/, [page("home")]);
    const res = await request(server)
      .put(`${MGMT}/pages/home/tr`)
      .send({ content: { hero: { title: "Hi" } } });

    expect(res.status).toBe(200);
    const [insert] = fakeDb.writes;
    expect(insert!.sql).toMatch(
      /on conflict \("page_key","locale"\) do update set "content" = \$\d+, "updated_by"/,
    );
    expect(setClause(insert!.sql)).not.toMatch(/"status"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining(["home", "tr", "draft", ids.admin]),
    );
  });

  it("PUT with a status sets it", async () => {
    fakeDb.on(/^insert into "site_pages"/, [page("home", "tr", "published")]);
    await request(server)
      .put(`${MGMT}/pages/home/tr`)
      .send({ content: {}, status: "published" });
    expect(setClause(fakeDb.writes[0]!.sql)).toMatch(/"status"/);
  });

  it("publish / unpublish set the status; 404 when the page does not exist", async () => {
    fakeDb.once(/^update "site_pages"/, [page("home", "tr", "published")]);
    const ok = await request(server).post(`${MGMT}/pages/home/tr/publish`);
    expect(ok.status).toBe(200);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining(["published", ids.admin, "home", "tr"]),
    );

    const missing = await request(server).post(`${MGMT}/pages/about/en/unpublish`);
    expect(missing.status).toBe(404);
  });

  it("GET returns a draft page to an editor, 404 when absent", async () => {
    fakeDb.once(/from "site_pages"/, [page("about")]);
    const found = await request(server).get(`${MGMT}/pages/about/tr`);
    expect(found.status).toBe(200);
    expect(found.body.status).toBe("draft");

    const missing = await request(server).get(`${MGMT}/pages/about/de`);
    expect(missing.status).toBe(404);
  });
});

// ------------------------------------------------------------------ blog

describe("management: blog posts", () => {
  beforeEach(() => signInAs("admin"));

  it.each([
    { locale: "tr", title: "T", slug: "Has Spaces" },
    { locale: "tr", title: "T", slug: "UPPER" },
    { locale: "tr", title: "T", slug: "ümlaut" },
    { locale: "fr", title: "T", slug: "ok" },
    { locale: "tr", title: "", slug: "ok" },
    { locale: "tr", title: "T", slug: "ok", bodyMarkdown: "x".repeat(100_001) },
    { locale: "tr", title: "T", slug: "ok", coverImageKey: "private/students/x/doc.pdf" },
  ])("400 on invalid post %#", async (body) => {
    const res = await request(server).post(`${MGMT}/blog/posts`).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("accepts a 100k-character Markdown body (larger than the 100kb default JSON limit)", async () => {
    fakeDb.on(/^insert into "blog_posts"/, [post()]);
    const res = await request(server)
      .post(`${MGMT}/blog/posts`)
      .send({ locale: "tr", title: "T", slug: "long", bodyMarkdown: "ğ".repeat(100_000) });
    expect(res.status).toBe(201);
  });

  // Announces a body over 1 MB but never sends it. Once a JSON parser runs it
  // waits for that body (body-parser drains the stream even to answer 413),
  // so no response arrives. A request refused before the parser is answered
  // at once. Not writing the body also avoids the ECONNRESET race a real
  // upload has when the server answers early.
  const READING_BODY = "server is reading the body";
  const statusWithoutSendingBody = (method: string, path: string) =>
    new Promise<number | typeof READING_BODY>((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const req = httpRequest({
        port,
        method,
        path,
        headers: { "content-type": "application/json", "content-length": "1100000" },
      });
      const timer = setTimeout(() => {
        req.destroy();
        resolve(READING_BODY);
      }, 1000);
      req.on("response", (res) => {
        clearTimeout(timer);
        res.resume();
        req.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (err.code !== "ECONNRESET") reject(err);
      });
      req.flushHeaders();
    });

  it.each([
    ["anonymous", 401],
    ["student", 403],
    ["consultant-without-permission", 403],
  ] as const)(
    "%s: refused before the 1 MB body is parsed (POST and PUT)",
    async (caller, status) => {
      actAs(caller);
      expect(await statusWithoutSendingBody("POST", `${MGMT}/blog/posts`)).toBe(status);
      expect(await statusWithoutSendingBody("PUT", `${MGMT}/pages/home/tr`)).toBe(status);
      expect(fakeDb.writes).toHaveLength(0);
    },
  );

  it("admin: the body is parsed once the access checks pass", async () => {
    actAs("admin");
    expect(await statusWithoutSendingBody("POST", `${MGMT}/blog/posts`)).toBe(READING_BODY);
  });

  it("other routes keep the 100kb default JSON limit", async () => {
    signInAs("admin");
    const res = await request(server)
      .post("/api/v1/courses")
      .send({ name: "x".repeat(200_000) });
    expect(res.status).toBe(413);
  });

  it("409 when the slug is already used in the same locale", async () => {
    fakeDb.on(/^insert into "blog_posts"/, uniqueViolation());
    const res = await request(server)
      .post(`${MGMT}/blog/posts`)
      .send({ locale: "tr", title: "T", slug: "vize-rehberi" });
    expect(res.status).toBe(409);
  });

  it("409 when an update moves the slug onto a taken one", async () => {
    fakeDb.on(/^update "blog_posts"/, uniqueViolation());
    const res = await request(server)
      .patch(`${MGMT}/blog/posts/${ids.entity}`)
      .send({ slug: "taken" });
    expect(res.status).toBe(409);
  });

  it("400 when the category or author does not exist", async () => {
    fakeDb.on(
      /^insert into "blog_posts"/,
      Object.assign(new Error("fk"), { code: "23503" }),
    );
    const res = await request(server)
      .post(`${MGMT}/blog/posts`)
      .send({ locale: "tr", title: "T", slug: "x", categoryId: ids.entity2 });
    expect(res.status).toBe(400);
  });

  it("create records the author of the change and sets publishedAt only when published", async () => {
    fakeDb.on(/^insert into "blog_posts"/, [post()]);
    await request(server)
      .post(`${MGMT}/blog/posts`)
      .send({ locale: "tr", title: "T", slug: "draft-one" });
    const draft = fakeDb.writes[0]!;
    expect(draft.params).toEqual(expect.arrayContaining(["draft", ids.admin]));
    expect(draft.params.some((p) => p instanceof Date)).toBe(false);

    fakeDb.reset();
    signInAs("admin");
    fakeDb.on(/^insert into "blog_posts"/, [post({ status: "published" })]);
    await request(server)
      .post(`${MGMT}/blog/posts`)
      .send({ locale: "tr", title: "T", slug: "live-one", status: "published" });
    const live = fakeDb.writes[0]!;
    expect(live.params.some((p) => typeof p === "string" && /^\d{4}-\d{2}-\d{2}T/.test(p))).toBe(true);
  });

  it("publish keeps the first publishedAt; unpublish returns to draft", async () => {
    fakeDb.on(/^update "blog_posts"/, [post({ status: "published" })]);
    const res = await request(server).post(`${MGMT}/blog/posts/${ids.entity}/publish`);
    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.sql).toMatch(/"published_at" = coalesce\("blog_posts"."published_at", now\(\)\)/);

    fakeDb.reset();
    signInAs("admin");
    fakeDb.on(/^update "blog_posts"/, [post()]);
    await request(server).post(`${MGMT}/blog/posts/${ids.entity}/unpublish`);
    expect(fakeDb.writes[0]!.params).toContain("draft");
    expect(setClause(fakeDb.writes[0]!.sql)).not.toMatch(/published_at/);
  });

  it("404 on unknown posts", async () => {
    for (const [method, path] of [
      ["get", `${MGMT}/blog/posts/${ids.entity}`],
      ["patch", `${MGMT}/blog/posts/${ids.entity}`],
      ["post", `${MGMT}/blog/posts/${ids.entity}/publish`],
      ["delete", `${MGMT}/blog/posts/${ids.entity}`],
    ] as const) {
      const res = await request(server)[method](path).send({ title: "x" });
      expect(res.status).toBe(404);
    }
  });

  it("delete removes the post", async () => {
    fakeDb.on(/^delete from "blog_posts"/, [{ id: ids.entity }]);
    const res = await request(server).delete(`${MGMT}/blog/posts/${ids.entity}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: ids.entity });
  });

  it("list filters by locale and status and paginates", async () => {
    fakeDb.on(/count\(\*\)/, 1);
    fakeDb.on(/from "blog_posts"/, [post({ coverImageKey: null })]);
    const res = await request(server).get(
      `${MGMT}/blog/posts?locale=en&status=draft&page=2&limit=5`,
    );
    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 2, limit: 5, total: 1 });
    const [list] = fakeDb.find(/^select .* from "blog_posts"/);
    expect(list!.params).toEqual(expect.arrayContaining(["en", "draft", 5, 5]));
  });

  it("a cover key must point at a stored, valid image", async () => {
    const coverImageKey = "site-content/blog-covers/00000000-0000-4000-8000-000000000001.webp";
    const body = { locale: "tr", title: "T", slug: "c", coverImageKey };

    storageMock.headObject.mockResolvedValueOnce({ exists: false });
    expect((await request(server).post(`${MGMT}/blog/posts`).send(body)).status).toBe(400);

    storageMock.headObject.mockResolvedValueOnce({
      exists: true,
      contentLength: 10,
      contentType: "application/pdf",
    });
    expect((await request(server).post(`${MGMT}/blog/posts`).send(body)).status).toBe(400);

    storageMock.headObject.mockResolvedValueOnce({
      exists: true,
      contentLength: 6 * 1024 * 1024,
      contentType: "image/webp",
    });
    expect((await request(server).post(`${MGMT}/blog/posts`).send(body)).status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);

    storageMock.headObject.mockResolvedValueOnce({
      exists: true,
      contentLength: 1000,
      contentType: "image/webp",
    });
    fakeDb.on(/^insert into "blog_posts"/, [post({ coverImageKey })]);
    const res = await request(server).post(`${MGMT}/blog/posts`).send(body);
    expect(res.status).toBe(201);
    expect(res.body.coverImageUrl).toMatch(
      new RegExp(`/api/v1/public/media/${coverImageKey}$`),
    );
  });
});

describe("management: categories and authors", () => {
  beforeEach(() => signInAs("admin"));

  it("category CRUD", async () => {
    const category = { id: ids.entity, slug: "vize", name: { tr: "Vize" } };
    fakeDb.on(/^insert into "blog_categories"/, [category]);
    fakeDb.on(/^update "blog_categories"/, [category]);
    fakeDb.on(/^delete from "blog_categories"/, [{ id: ids.entity }]);
    fakeDb.on(/from "blog_categories"/, [category]);

    expect((await request(server).get(`${MGMT}/blog/categories`)).body.data).toEqual([category]);
    expect(
      (await request(server).post(`${MGMT}/blog/categories`).send({ slug: "vize", name: { tr: "Vize" } })).status,
    ).toBe(201);
    expect(
      (await request(server).patch(`${MGMT}/blog/categories/${ids.entity}`).send({ name: { en: "Visa" } })).status,
    ).toBe(200);
    expect((await request(server).delete(`${MGMT}/blog/categories/${ids.entity}`)).status).toBe(200);
  });

  it("category validation and conflicts", async () => {
    expect(
      (await request(server).post(`${MGMT}/blog/categories`).send({ slug: "x", name: {} })).status,
    ).toBe(400);
    fakeDb.on(/^insert into "blog_categories"/, uniqueViolation());
    expect(
      (await request(server).post(`${MGMT}/blog/categories`).send({ slug: "x", name: { tr: "X" } })).status,
    ).toBe(409);
    expect(
      (await request(server).patch(`${MGMT}/blog/categories/${ids.entity}`).send({ slug: "y" })).status,
    ).toBe(404);
    expect((await request(server).delete(`${MGMT}/blog/categories/${ids.entity}`)).status).toBe(404);
  });

  it("author CRUD with an avatar URL", async () => {
    const avatarKey = "site-content/author-avatars/00000000-0000-4000-8000-000000000002.png";
    const author = { id: ids.entity, name: "Ada", bio: null, avatarKey, userId: null };
    storageMock.headObject.mockResolvedValue({
      exists: true,
      contentLength: 1000,
      contentType: "image/png",
    });
    fakeDb.on(/^insert into "blog_authors"/, [author]);
    fakeDb.on(/^update "blog_authors"/, [author]);
    fakeDb.on(/^delete from "blog_authors"/, [{ id: ids.entity }]);
    fakeDb.on(/from "blog_authors"/, [author]);

    const list = await request(server).get(`${MGMT}/blog/authors`);
    expect(list.body.data[0].avatarUrl).toMatch(/\/api\/v1\/public\/media\/site-content\/author-avatars\//);
    expect((await request(server).post(`${MGMT}/blog/authors`).send({ name: "Ada", avatarKey })).status).toBe(201);
    expect((await request(server).patch(`${MGMT}/blog/authors/${ids.entity}`).send({ bio: "x" })).status).toBe(200);
    expect((await request(server).delete(`${MGMT}/blog/authors/${ids.entity}`)).status).toBe(200);
  });

  it("author 404s and validation", async () => {
    expect((await request(server).post(`${MGMT}/blog/authors`).send({ name: "" })).status).toBe(400);
    expect((await request(server).patch(`${MGMT}/blog/authors/${ids.entity}`).send({ name: "B" })).status).toBe(404);
    expect((await request(server).delete(`${MGMT}/blog/authors/${ids.entity}`)).status).toBe(404);
    fakeDb.on(/^insert into "blog_authors"/, Object.assign(new Error("fk"), { code: "23503" }));
    expect(
      (await request(server).post(`${MGMT}/blog/authors`).send({ name: "B", userId: ids.entity2 })).status,
    ).toBe(400);
  });
});

describe("management: image uploads", () => {
  beforeEach(() => signInAs("admin"));

  it("returns a server-generated key and a presigned POST capped at 5 MB", async () => {
    storageMock.getUploadUrl.mockResolvedValue({
      upload: { url: "https://s3.example/bucket", fields: { key: "k" } },
    });
    const res = await request(server)
      .post(`${MGMT}/uploads`)
      .send({ purpose: "blog-cover", mimeType: "image/png", sizeBytes: 1234 });

    expect(res.status).toBe(201);
    expect(res.body.key).toMatch(/^site-content\/blog-covers\/[0-9a-f-]{36}\.png$/);
    expect(res.body.upload.url).toBe("https://s3.example/bucket");
    expect(storageMock.getUploadUrl).toHaveBeenCalledWith(
      res.body.key,
      "image/png",
      5 * 1024 * 1024,
    );
  });

  it.each([
    { purpose: "blog-cover", mimeType: "image/gif", sizeBytes: 10 },
    { purpose: "blog-cover", mimeType: "image/svg+xml", sizeBytes: 10 },
    { purpose: "blog-cover", mimeType: "image/png", sizeBytes: 6 * 1024 * 1024 },
    { purpose: "document", mimeType: "image/png", sizeBytes: 10 },
  ])("400 on %j", async (body) => {
    const res = await request(server).post(`${MGMT}/uploads`).send(body);
    expect(res.status).toBe(400);
    expect(storageMock.getUploadUrl).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ public

describe("public endpoints", () => {
  it("a page is served only when published", async () => {
    const res = await request(server).get(`${PUBLIC}/pages/home?locale=en`);
    expect(res.status).toBe(404);
    const [query] = fakeDb.queries;
    expect(query!.params).toEqual(["home", "en", "published", 1]);

    fakeDb.on(/from "site_pages"/, [
      { pageKey: "home", locale: "en", content: { hero: {} }, updatedAt: "2026-12-04T00:00:00.000Z" },
    ]);
    const ok = await request(server).get(`${PUBLIC}/pages/home?locale=en`);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({
      pageKey: "home",
      locale: "en",
      content: { hero: {} },
      updatedAt: "2026-12-04T00:00:00.000Z",
    });
  });

  it("defaults the locale to tr and rejects unknown keys and locales", async () => {
    await request(server).get(`${PUBLIC}/pages/footer`);
    expect(fakeDb.queries[0]!.params).toEqual(["footer", "tr", "published", 1]);

    expect((await request(server).get(`${PUBLIC}/pages/admin-secrets`)).status).toBe(400);
    expect((await request(server).get(`${PUBLIC}/pages/home?locale=fr`)).status).toBe(400);
  });

  it("legal pages are public once published", async () => {
    fakeDb.on(/from "site_pages"/, [{ pageKey: "impressum", locale: "de", content: {}, updatedAt: "x" }]);
    expect((await request(server).get(`${PUBLIC}/pages/impressum?locale=de`)).status).toBe(200);
  });

  it("a post is served only when published (a draft slug is 404)", async () => {
    const res = await request(server).get(`${PUBLIC}/blog/vize-rehberi?locale=tr`);
    expect(res.status).toBe(404);
    const [query] = fakeDb.queries;
    expect(query!.params).toEqual(expect.arrayContaining(["vize-rehberi", "tr", "published"]));
  });

  it("a published post is returned with body, category name in its locale and image URLs", async () => {
    // findFirst: the relational fake returns the row as-is.
    fakeDb.on(/from "blog_posts"/, {
        ...post({
          status: "published",
          locale: "en",
          coverImageKey: "site-content/blog-covers/00000000-0000-4000-8000-000000000001.jpg",
          publishedAt: "2026-12-01T00:00:00.000Z",
        }),
        category: { id: ids.entity2, slug: "vize", name: { tr: "Vize", en: "Visa" } },
        author: { id: ids.entity2, name: "Ada", bio: "b", avatarKey: null, userId: null },
    });
    const res = await request(server).get(`${PUBLIC}/blog/vize-rehberi?locale=en`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      slug: "vize-rehberi",
      bodyMarkdown: "# Vize",
      category: { slug: "vize", name: "Visa" },
      author: { name: "Ada", bio: "b", avatarUrl: null },
    });
    expect(res.body.coverImageUrl).toMatch(/\/api\/v1\/public\/media\/site-content\/blog-covers\/.+\.jpg$/);
    // Internal fields stay internal.
    expect(res.body).not.toHaveProperty("createdBy");
    expect(res.body).not.toHaveProperty("status");
  });

  it("the list returns only published posts of the locale, without bodies", async () => {
    fakeDb.on(/count\(\*\)/, 1);
    fakeDb.on(/from "blog_posts"/, [
      { ...post({ status: "published" }), category: null, author: null },
    ]);

    const res = await request(server).get(`${PUBLIC}/blog?locale=tr&page=1`);

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 1, limit: 12, total: 1 });
    expect(res.body.data[0]).not.toHaveProperty("bodyMarkdown");
    for (const q of fakeDb.find(/from "blog_posts"/)) {
      expect(q.params).toEqual(expect.arrayContaining(["tr", "published"]));
    }
  });

  it("filters by category slug; an unknown category gives an empty page", async () => {
    const empty = await request(server).get(`${PUBLIC}/blog?category=nope`);
    expect(empty.body).toEqual({ data: [], pagination: { page: 1, limit: 12, total: 0 } });

    fakeDb.on(/from "blog_categories"/, [{ id: ids.entity2 }]);
    await request(server).get(`${PUBLIC}/blog?category=vize`);
    const list = fakeDb.find(/from "blog_posts"/)[0]!;
    expect(list.params).toContain(ids.entity2);
  });

  it("categories are localized", async () => {
    fakeDb.on(/from "blog_categories"/, [
      { id: ids.entity, slug: "vize", name: { tr: "Vize", en: "Visa" } },
      { id: ids.entity2, slug: "dil", name: { tr: "Dil Kursu" } },
    ]);
    const res = await request(server).get(`${PUBLIC}/blog/categories?locale=de`);
    expect(res.body.data).toEqual([
      { id: ids.entity, slug: "vize", name: "Visa" },
      { id: ids.entity2, slug: "dil", name: "Dil Kursu" },
    ]);
  });

  it("the sitemap lists published posts only", async () => {
    fakeDb.on(/from "blog_posts"/, [{ slug: "a", locale: "tr", updatedAt: "x" }]);
    const res = await request(server).get(`${PUBLIC}/blog/sitemap`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([{ slug: "a", locale: "tr", updatedAt: "x" }]);
    expect(fakeDb.queries[0]!.params).toEqual(["published"]);
  });

  it("media redirects content images only, with a cross-origin CORP header", async () => {
    storageMock.getDownloadUrl.mockResolvedValue("https://s3.example/signed");
    const key = "site-content/blog-covers/00000000-0000-4000-8000-000000000001.jpg";

    const res = await request(server).get(`${PUBLIC}/media/${key}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://s3.example/signed");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(storageMock.getDownloadUrl).toHaveBeenCalledWith(
      key,
      "00000000-0000-4000-8000-000000000001.jpg",
    );

    for (const other of [
      "private/students/x/documents/passport.pdf",
      "site-content/../private/students/x.pdf",
      // Under the prefix but not a key createImageUpload generates.
      "site-content/notes.pdf",
      "site-content/blog-covers/passport.pdf",
      "site-content/blog-covers/cover.jpg",
      "site-content/other/00000000-0000-4000-8000-000000000001.jpg",
      "site-content/blog-covers/00000000-0000-4000-8000-000000000001.svg",
    ]) {
      const denied = await request(server).get(`${PUBLIC}/media/${other}`);
      expect(denied.status).toBe(404);
    }
    expect(storageMock.getDownloadUrl).toHaveBeenCalledTimes(1);
  });

  it("needs no session", async () => {
    signOut();
    expect((await request(server).get(`${PUBLIC}/blog/categories`)).status).toBe(200);
  });
});
