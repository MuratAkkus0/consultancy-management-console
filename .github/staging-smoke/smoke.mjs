// Staging smoke checks for Site Content (AKK-366 / AKK-375).
//
// Runs inside .github/workflows/staging-smoke.yml against a throwaway stack
// (Postgres + Valkey service containers, backend and frontend started on the
// runner). Every check appends one JSON line to $SMOKE_RESULTS; summary.mjs
// turns them into the PASS/FAIL table and decides the job result.
//
//   node smoke.mjs api   items 1, 2, 3 (API side), 4 (API side), 6 (probes)
//   node smoke.mjs web   items 3 (frontend side) and 5
//   node smoke.mjs logs  item 6 (scan the captured backend stdout)
//
// All credentials are throwaway values defined in the workflow. Nothing here
// talks to AWS: the presigned POST is only inspected, never used.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const API = env("SMOKE_API_URL"); // backend, direct
const WEB = env("SMOKE_WEB_URL"); // frontend (the browser origin)
const RESULTS = env("SMOKE_RESULTS");
const STATE = env("SMOKE_STATE"); // ids/markers shared between phases
const BACKEND_DIR = env("SMOKE_BACKEND_DIR");
const RUN = env("SMOKE_RUN_ID");

const ADMIN = { email: env("SEED_ADMIN_EMAIL"), password: env("SEED_ADMIN_PASSWORD") };
const CONSULTANT = {
  email: `smoke-consultant-${RUN}@smoke.test`,
  password: env("SMOKE_CONSULTANT_PASSWORD"),
};
// Item 6 probes: values that must never reach the backend log.
const PII_EMAIL = `pii-probe-${RUN}@smoke.test`;
const PII_SEARCH = `PiiSearchProbe${RUN}`;

const MARK = {
  about: `AKK375 about ${RUN}`,
  pricing: `AKK375 pricing ${RUN}`,
  postTitle: `AKK375 Yayinda ${RUN}`,
  postSlug: `smoke-pub-${RUN}`,
  draftTitle: `AKK375 Taslak ${RUN}`,
  draftSlug: `smoke-draft-${RUN}`,
};

// ------------------------------------------------------------------ results

const record = (item, name, pass, detail = "") => {
  appendFileSync(RESULTS, `${JSON.stringify({ item, name, pass: Boolean(pass), detail: String(detail).slice(0, 300) })}\n`);
  console.log(`${pass ? "PASS" : "FAIL"} [${item}] ${name}${detail ? ` - ${detail}` : ""}`);
};

// Runs one check; an exception is a FAIL of that check, not a crash.
const check = async (item, name, fn) => {
  try {
    const out = await fn();
    if (out === true || out === undefined) record(item, name, true);
    else if (out === false) record(item, name, false);
    else record(item, name, out.pass, out.detail);
  } catch (err) {
    record(item, name, false, err instanceof Error ? err.message : String(err));
  }
};

const expectStatus = (res, ...statuses) => ({
  pass: statuses.includes(res.status),
  detail: `HTTP ${res.status}${statuses.includes(res.status) ? "" : ` (expected ${statuses.join("/")}) ${res.text.slice(0, 160)}`}`,
});

// ------------------------------------------------------------------ http

const request = async (base, method, path, { cookie, body, headers = {} } = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: {
      Origin: WEB,
      Accept: "application/json, text/html;q=0.9, */*;q=0.8",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, headers: res.headers, text, json };
};
const api = (method, path, opts) => request(API, method, path, opts);

const signIn = async ({ email, password }) => {
  const res = await fetch(`${API}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { Origin: WEB, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) {
    throw new Error(`sign-in ${email.replace(/@.*/, "@…")} -> HTTP ${res.status}`);
  }
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  if (!cookie.includes("session_token")) throw new Error("no session cookie");
  return cookie;
};

const seed = () =>
  execFileSync("npx", ["tsx", "scripts/seed-site-content.ts"], {
    cwd: BACKEND_DIR,
    encoding: "utf8",
    env: process.env,
  });

const psql = (sql) =>
  execFileSync("psql", [env("DATABASE_URL"), "-tAc", sql], { encoding: "utf8" }).trim();

const loadState = () => JSON.parse(readFileSync(STATE, "utf8"));
const saveState = (state) => writeFileSync(STATE, JSON.stringify(state, null, 2));

// ------------------------------------------------------------------ phase: api

async function phaseApi() {
  const state = { marks: MARK };

  // ---- item 1: migrations + idempotent seed
  await check(1, "migration 0025 applied (site_pages, blog_posts tables exist)", () => {
    const tables = psql(
      "select string_agg(table_name, ',' order by table_name) from information_schema.tables where table_schema='public' and table_name in ('site_pages','blog_posts','blog_categories','blog_authors')",
    );
    const migrations = psql("select count(*) from drizzle.__drizzle_migrations");
    return {
      pass: ["blog_authors", "blog_categories", "blog_posts", "site_pages"].every((t) => tables.split(",").includes(t)),
      detail: `tables=${tables}; drizzle migrations applied=${migrations}`,
    };
  });

  const seed1 = seed();
  await check(1, "seed run 1 inserts the pages", () => ({
    pass: /Pages: [1-9]\d* inserted/.test(seed1),
    detail: seed1.trim(),
  }));

  const admin = await signIn(ADMIN);
  state.adminCookie = admin;

  const aboutBefore = await api("GET", "/api/v1/site-content/pages/about/tr", { cookie: admin });
  const aboutContent = structuredClone(aboutBefore.json?.content ?? {});
  aboutContent.header = { ...(aboutContent.header ?? {}), title: MARK.about };
  await check(1, "admin edits page about/tr between the seed runs", async () =>
    expectStatus(await api("PUT", "/api/v1/site-content/pages/about/tr", { cookie: admin, body: { content: aboutContent } }), 200),
  );

  const seed2 = seed();
  await check(1, "seed run 2 inserts nothing", () => ({
    pass: /Pages: 0 inserted/.test(seed2) && /Categories: 0 inserted/.test(seed2),
    detail: seed2.trim(),
  }));
  await check(1, "admin edit survives the second seed run", async () => {
    const res = await api("GET", "/api/v1/site-content/pages/about/tr", { cookie: admin });
    return {
      pass: res.status === 200 && res.json?.content?.header?.title === MARK.about && res.json?.status === "published",
      detail: `HTTP ${res.status}, header.title=${JSON.stringify(res.json?.content?.header?.title)}, status=${res.json?.status}`,
    };
  });

  // ---- item 2: page edit / publish / unpublish, blog post, cover presigned POST
  const pricing = await api("GET", "/api/v1/site-content/pages/pricing/tr", { cookie: admin });
  const pricingContent = { ...(pricing.json?.content ?? {}), title: MARK.pricing };
  const publicPricing = () => api("GET", "/api/v1/public/pages/pricing?locale=tr");

  await check(2, "edit page pricing/tr and save it as draft", async () =>
    expectStatus(await api("PUT", "/api/v1/site-content/pages/pricing/tr", { cookie: admin, body: { content: pricingContent, status: "draft" } }), 200),
  );
  await check(2, "draft page is not public (404)", async () => expectStatus(await publicPricing(), 404));
  await check(2, "publish page pricing/tr", async () =>
    expectStatus(await api("POST", "/api/v1/site-content/pages/pricing/tr/publish", { cookie: admin }), 200),
  );
  await check(2, "published page shows the edit publicly", async () => {
    const res = await publicPricing();
    return { pass: res.status === 200 && res.json?.content?.title === MARK.pricing, detail: `HTTP ${res.status}, title=${JSON.stringify(res.json?.content?.title)}` };
  });
  await check(2, "unpublish page pricing/tr", async () =>
    expectStatus(await api("POST", "/api/v1/site-content/pages/pricing/tr/unpublish", { cookie: admin }), 200),
  );
  await check(2, "unpublished page is gone publicly (404)", async () => expectStatus(await publicPricing(), 404));
  // Leave the site complete for the frontend checks.
  await check(2, "re-publish page pricing/tr", async () =>
    expectStatus(await api("POST", "/api/v1/site-content/pages/pricing/tr/publish", { cookie: admin }), 200),
  );

  await check(2, "cover presigned POST: URL, key, fields, content-length-range, SSE", async () => {
    const res = await api("POST", "/api/v1/site-content/uploads", {
      cookie: admin,
      body: { purpose: "blog-cover", mimeType: "image/png", sizeBytes: 2048 },
    });
    if (res.status !== 201) return expectStatus(res, 201);
    const { key, upload } = res.json;
    const fields = upload?.fields ?? {};
    const policy = JSON.parse(Buffer.from(fields.Policy ?? "", "base64").toString("utf8"));
    const conditions = policy.conditions ?? [];
    const has = (pred) => conditions.some(pred);
    const problems = [];
    if (!/^site-content\/blog-covers\/[0-9a-f-]{36}\.png$/.test(key)) problems.push(`key=${key}`);
    if (!/^https:\/\/.*amazonaws\.com/.test(upload?.url ?? "")) problems.push(`url=${upload?.url}`);
    if (!(upload.url.includes(env("AWS_STUDENT_DOCUMENTS_BUCKET_NAME")) || fields.bucket === env("AWS_STUDENT_DOCUMENTS_BUCKET_NAME"))) problems.push("bucket missing");
    if (fields.key !== key) problems.push("fields.key != key");
    if (fields["Content-Type"] !== "image/png") problems.push("Content-Type field");
    if (fields["x-amz-server-side-encryption"] !== "AES256") problems.push("SSE field");
    for (const f of ["Policy", "X-Amz-Signature", "X-Amz-Credential", "X-Amz-Algorithm", "X-Amz-Date"]) {
      if (!fields[f]) problems.push(`missing ${f}`);
    }
    if (!has((c) => Array.isArray(c) && c[0] === "content-length-range" && c[1] === 1 && c[2] === 5 * 1024 * 1024)) problems.push("content-length-range [1, 5242880] missing");
    if (!has((c) => Array.isArray(c) && c[0] === "eq" && c[1] === "$Content-Type" && c[2] === "image/png")) problems.push("Content-Type condition missing");
    if (!has((c) => (Array.isArray(c) && c[1] === "$x-amz-server-side-encryption" && c[2] === "AES256") || c?.["x-amz-server-side-encryption"] === "AES256")) problems.push("SSE condition missing");
    if (!(Date.parse(policy.expiration) > Date.now())) problems.push(`expiration=${policy.expiration}`);
    return {
      pass: problems.length === 0,
      detail: problems.length ? problems.join("; ") : `key=${key}, expires=${policy.expiration}, ${conditions.length} policy conditions`,
    };
  });
  await check(2, "presigned POST refuses a file over 5 MB (400)", async () =>
    expectStatus(await api("POST", "/api/v1/site-content/uploads", { cookie: admin, body: { purpose: "blog-cover", mimeType: "image/png", sizeBytes: 6 * 1024 * 1024 } }), 400),
  );
  await check(2, "presigned POST refuses a non-image type (400)", async () =>
    expectStatus(await api("POST", "/api/v1/site-content/uploads", { cookie: admin, body: { purpose: "blog-cover", mimeType: "image/gif", sizeBytes: 2048 } }), 400),
  );

  const post = await api("POST", "/api/v1/site-content/blog/posts", {
    cookie: admin,
    body: {
      locale: "tr",
      title: MARK.postTitle,
      slug: MARK.postSlug,
      excerpt: "Staging smoke post.",
      bodyMarkdown: `# ${MARK.postTitle}\n\nSmoke body.`,
    },
  });
  state.postId = post.json?.id;
  await check(2, "create blog post (draft)", () => ({
    pass: post.status === 201 && post.json?.status === "draft" && Boolean(post.json?.id),
    detail: `HTTP ${post.status}, status=${post.json?.status}`,
  }));
  await check(2, "publish blog post", async () => {
    const res = await api("POST", `/api/v1/site-content/blog/posts/${state.postId}/publish`, { cookie: admin });
    return { pass: res.status === 200 && res.json?.status === "published" && Boolean(res.json?.publishedAt), detail: `HTTP ${res.status}, status=${res.json?.status}` };
  });

  const draft = await api("POST", "/api/v1/site-content/blog/posts", {
    cookie: admin,
    body: { locale: "tr", title: MARK.draftTitle, slug: MARK.draftSlug, bodyMarkdown: "Draft body." },
  });
  state.draftId = draft.json?.id;
  await check(3, "create a draft post (stays unpublished)", () => ({
    pass: draft.status === 201 && draft.json?.status === "draft",
    detail: `HTTP ${draft.status}, status=${draft.json?.status}`,
  }));

  // ---- item 3 (API side): published visible, draft hidden
  await check(3, "API: public blog list has the published post, not the draft", async () => {
    const res = await api("GET", "/api/v1/public/blog?locale=tr&limit=50");
    const slugs = (res.json?.data ?? []).map((p) => p.slug);
    return {
      pass: res.status === 200 && slugs.includes(MARK.postSlug) && !slugs.includes(MARK.draftSlug),
      detail: `HTTP ${res.status}, slugs=${slugs.join(",")}`,
    };
  });
  await check(3, "API: draft detail is 404", async () => expectStatus(await api("GET", `/api/v1/public/blog/${MARK.draftSlug}?locale=tr`), 404));
  await check(3, "API: published detail is 200", async () => expectStatus(await api("GET", `/api/v1/public/blog/${MARK.postSlug}?locale=tr`), 200));
  await check(3, "API: blog sitemap has the published post, not the draft", async () => {
    const res = await api("GET", "/api/v1/public/blog/sitemap");
    const slugs = (res.json?.data ?? []).map((p) => p.slug);
    return { pass: res.status === 200 && slugs.includes(MARK.postSlug) && !slugs.includes(MARK.draftSlug), detail: `HTTP ${res.status}, slugs=${slugs.join(",")}` };
  });

  // ---- item 4 (API side): consultant permission
  const created = await api("POST", "/api/v1/consultants", {
    cookie: admin,
    body: { firstName: "Smoke", lastName: "Consultant", email: CONSULTANT.email, password: CONSULTANT.password },
  });
  state.consultantId = created.json?.id;
  await check(4, "admin creates a consultant (can_manage_content=false)", () => ({
    pass: created.status === 201 && Boolean(state.consultantId),
    detail: `HTTP ${created.status}, can_manage_content=${psql(`select can_manage_content from consultant_profiles where user_id='${state.consultantId}'`)}`,
  }));

  const consultant = await signIn(CONSULTANT);
  const contentCalls = [
    ["GET", "/api/v1/site-content/pages"],
    ["GET", "/api/v1/site-content/pages/about/tr"],
    ["PUT", "/api/v1/site-content/pages/about/tr", { content: { title: "x" } }],
    ["GET", "/api/v1/site-content/blog/posts"],
    ["POST", "/api/v1/site-content/blog/posts", { locale: "tr", title: "x", slug: "x" }],
    ["POST", "/api/v1/site-content/uploads", { purpose: "blog-cover", mimeType: "image/png", sizeBytes: 10 }],
  ];
  for (const [method, path, body] of contentCalls) {
    await check(4, `switch off: ${method} ${path.replace("/api/v1/site-content", "")} -> 403`, async () =>
      expectStatus(await api(method, path, { cookie: consultant, body }), 403),
    );
  }
  await check(4, "switch off: GET /me reports canManageContent=false", async () => {
    const res = await api("GET", "/api/v1/me", { cookie: consultant });
    return { pass: res.status === 200 && res.json?.canManageContent === false, detail: `HTTP ${res.status}, canManageContent=${res.json?.canManageContent}` };
  });

  await check(4, "admin turns the switch on", async () => {
    const res = await api("PATCH", `/api/v1/consultants/${state.consultantId}/content-permission`, { cookie: admin, body: { canManageContent: true } });
    return { pass: res.status === 200 && res.json?.canManageContent === true, detail: `HTTP ${res.status}` };
  });
  await check(4, "switch on: GET /me reports canManageContent=true", async () => {
    const res = await api("GET", "/api/v1/me", { cookie: consultant });
    return { pass: res.status === 200 && res.json?.canManageContent === true, detail: `HTTP ${res.status}, canManageContent=${res.json?.canManageContent}` };
  });
  await check(4, "switch on: list pages 200, legal pages not listed", async () => {
    const res = await api("GET", "/api/v1/site-content/pages", { cookie: consultant });
    const keys = (Array.isArray(res.json) ? res.json : res.json?.data ?? []).map((p) => p.pageKey);
    const legal = keys.filter((k) => ["impressum", "datenschutz", "agb"].includes(k));
    return { pass: res.status === 200 && keys.includes("about") && legal.length === 0, detail: `HTTP ${res.status}, legal listed=${legal.join(",") || "none"}` };
  });
  await check(4, "switch on: GET /pages/about/tr 200", async () =>
    expectStatus(await api("GET", "/api/v1/site-content/pages/about/tr", { cookie: consultant }), 200),
  );
  await check(4, "switch on: GET /blog/posts 200", async () =>
    expectStatus(await api("GET", "/api/v1/site-content/blog/posts", { cookie: consultant }), 200),
  );
  for (const key of ["impressum", "datenschutz", "agb"]) {
    await check(4, `switch on: GET legal page ${key}/tr -> 403`, async () =>
      expectStatus(await api("GET", `/api/v1/site-content/pages/${key}/tr`, { cookie: consultant }), 403),
    );
  }
  await check(4, "switch on: PUT legal page impressum/tr -> 403", async () =>
    expectStatus(await api("PUT", "/api/v1/site-content/pages/impressum/tr", { cookie: consultant, body: { content: { title: "x" } } }), 403),
  );
  await check(4, "switch on: publish legal page agb/tr -> 403", async () =>
    expectStatus(await api("POST", "/api/v1/site-content/pages/agb/tr/publish", { cookie: consultant }), 403),
  );

  // ---- item 6 probes: an email and a search value in requests
  await check(6, "probe: admin GET with search= and email= query values", async () =>
    expectStatus(
      await api("GET", `/api/v1/students?search=${encodeURIComponent(PII_SEARCH)}&email=${encodeURIComponent(PII_EMAIL)}&page=1`, { cookie: admin }),
      200,
      400,
    ),
  );
  await check(6, "probe: content list with search= value", async () =>
    expectStatus(await api("GET", `/api/v1/site-content/blog/posts?search=${encodeURIComponent(PII_SEARCH)}`, { cookie: admin }), 200, 400),
  );
  await check(6, "probe: failed sign-in with the probe email (401)", async () =>
    expectStatus(await api("POST", "/api/auth/sign-in/email", { body: { email: PII_EMAIL, password: "wrong-password-123" } }), 401),
  );

  saveState(state);
}

// ------------------------------------------------------------------ phase: web

async function phaseWeb() {
  const state = loadState();
  const web = (path) =>
    request(WEB, "GET", path, { headers: { Accept: "text/html,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "tr", Cookie: "NEXT_LOCALE=tr" } });

  // ---- item 3 (frontend side)
  for (const path of ["/home", "/services", "/pricing", "/about", "/contact", "/success-stories", "/blog", "/impressum", "/datenschutz", "/agb"]) {
    await check(3, `web: ${path} -> 200`, async () => expectStatus(await web(path), 200));
  }
  await check(3, "web: /about shows the admin edit", async () => {
    const res = await web("/about");
    return { pass: res.status === 200 && res.text.includes(MARK.about), detail: `HTTP ${res.status}, marker ${res.text.includes(MARK.about) ? "found" : "missing"}` };
  });
  await check(3, "web: /blog lists the published post, not the draft", async () => {
    const res = await web("/blog");
    const hasPub = res.text.includes(MARK.postTitle);
    const hasDraft = res.text.includes(MARK.draftTitle) || res.text.includes(MARK.draftSlug);
    return { pass: res.status === 200 && hasPub && !hasDraft, detail: `HTTP ${res.status}, published ${hasPub ? "listed" : "missing"}, draft ${hasDraft ? "LISTED" : "absent"}` };
  });
  await check(3, "web: published post detail -> 200 with its title", async () => {
    const res = await web(`/blog/${MARK.postSlug}`);
    return { pass: res.status === 200 && res.text.includes(MARK.postTitle), detail: `HTTP ${res.status}` };
  });
  // Next streams metadata to browsers, so notFound() arrives after the 200
  // status line (a soft 404 with noindex). Crawlers get blocking metadata
  // and a real 404 status; app/(public)/blog/[slug] relies on that.
  await check(3, "web: draft post detail -> 404 for a crawler (Googlebot UA)", async () => {
    const res = await request(WEB, "GET", `/blog/${MARK.draftSlug}`, {
      headers: { Accept: "text/html", "Accept-Language": "tr", Cookie: "NEXT_LOCALE=tr", "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" },
    });
    return { pass: res.status === 404 && !res.text.includes(MARK.draftTitle), detail: `HTTP ${res.status}, draft title ${res.text.includes(MARK.draftTitle) ? "PRESENT" : "absent"}` };
  });
  await check(3, "web: draft post detail in a browser = not-found page, noindex, no draft content", async () => {
    const res = await request(WEB, "GET", `/blog/${MARK.draftSlug}`, {
      headers: { Accept: "text/html", "Accept-Language": "tr", Cookie: "NEXT_LOCALE=tr", "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36" },
    });
    const noindex = /<meta name="robots" content="noindex/.test(res.text);
    const hasDraft = res.text.includes(MARK.draftTitle) || res.text.includes("Draft body.");
    return {
      pass: (res.status === 404 || res.status === 200) && noindex && !hasDraft,
      detail: `HTTP ${res.status}, noindex=${noindex}, draft content ${hasDraft ? "PRESENT" : "absent"}`,
    };
  });

  // ---- items 3 + 5: sitemap and robots
  const sitemap = await web("/sitemap.xml");
  const site = env("NEXT_PUBLIC_SITE_URL");
  await check(5, "web: /sitemap.xml -> 200 XML urlset", () => ({
    pass: sitemap.status === 200 && /xml/.test(sitemap.headers.get("content-type") ?? "") && sitemap.text.includes("<urlset"),
    detail: `HTTP ${sitemap.status}, content-type=${sitemap.headers.get("content-type")}`,
  }));
  await check(5, "web: sitemap lists the content and legal pages", () => {
    const missing = ["/home", "/services", "/pricing", "/about", "/contact", "/success-stories", "/blog", "/impressum", "/datenschutz", "/agb"].filter(
      (p) => !sitemap.text.includes(`<loc>${site}${p}</loc>`),
    );
    return { pass: missing.length === 0, detail: missing.length ? `missing: ${missing.join(",")}` : "all 10 pages listed" };
  });
  await check(3, "web: sitemap has the published post, not the draft", () => {
    const hasPub = sitemap.text.includes(`/blog/${MARK.postSlug}<`);
    const hasDraft = sitemap.text.includes(MARK.draftSlug);
    return { pass: hasPub && !hasDraft, detail: `published ${hasPub ? "listed" : "missing"}, draft ${hasDraft ? "LISTED" : "absent"}` };
  });
  const robots = await web("/robots.txt");
  await check(5, "web: /robots.txt -> 200 with Disallow /dashboard and the sitemap URL", () => ({
    pass:
      robots.status === 200 &&
      /^Disallow: \/dashboard$/m.test(robots.text) &&
      robots.text.includes(`Sitemap: ${site}/sitemap.xml`),
    detail: `HTTP ${robots.status}: ${robots.text.replace(/\s+/g, " ").trim()}`,
  }));
  saveState(state);
}

// ------------------------------------------------------------------ phase: logs

async function phaseLogs() {
  const log = readFileSync(env("SMOKE_BACKEND_LOG"), "utf8");
  const lines = log.split("\n");
  const probes = { "probe email": PII_EMAIL, "probe search value": PII_SEARCH, "consultant email": CONSULTANT.email, "admin email": ADMIN.email };
  for (const [label, value] of Object.entries(probes)) {
    const hits = lines.filter((l) => l.includes(value) || l.includes(encodeURIComponent(value))).length;
    await check(6, `backend stdout has no ${label}`, () => ({ pass: hits === 0, detail: `${hits} line(s) contain it (scanned ${lines.length} lines)` }));
  }
  // Non-vacuous: the probe requests were logged, with the values masked.
  const masked = lines.filter((l) => l.includes("/api/v1/students?") && l.includes("search=[redacted]") && l.includes("email=[redacted]"));
  await check(6, "probe request is in the log with search/email masked", () => ({ pass: masked.length > 0, detail: `${masked.length} masked line(s)` }));
  const signInLines = lines.filter((l) => l.includes("/api/auth/sign-in/email") && l.includes("401"));
  await check(6, "failed sign-in probe is in the log", () => ({ pass: signInLines.length > 0, detail: `${signInLines.length} line(s)` }));

  const excerpt = lines.filter(
    (l) => l.includes("/api/v1/students?") || l.includes("/api/v1/site-content/blog/posts?search") || l.includes("/api/auth/sign-in/email") || /"level":(40|50)/.test(l),
  );
  writeFileSync(env("SMOKE_LOG_EXCERPT"), `${excerpt.join("\n")}\n`);
}

const phase = process.argv[2];
const phases = { api: phaseApi, web: phaseWeb, logs: phaseLogs };
if (!phases[phase]) {
  console.error(`usage: node smoke.mjs ${Object.keys(phases).join("|")}`);
  process.exit(2);
}
try {
  await phases[phase]();
} catch (err) {
  // A crash fails the phase's item in the summary (missing or failing checks).
  record(`phase:${phase}`, "phase crashed", false, err instanceof Error ? err.stack : String(err));
  process.exitCode = 1;
}
