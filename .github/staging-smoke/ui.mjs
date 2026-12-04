// Browser checks for Site Content (AKK-375): the admin "Site İçeriği" tab and
// the consultant 403 / switch-on / legal-page behaviour on the admin URLs.
// Copied into the frontend checkout by the workflow so `playwright` resolves
// from the frontend's own dependencies. Results go to $SMOKE_RESULTS (one
// JSON line per check). The consultant's permission is toggled through the
// API with the admin's session cookie.
import { appendFileSync, mkdirSync } from "node:fs";
import { chromium } from "playwright";

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

const WEB = env("SMOKE_WEB_URL");
const API = env("SMOKE_API_URL");
const RESULTS = env("SMOKE_RESULTS");
const RUN = env("SMOKE_RUN_ID");
const SHOTS = env("SMOKE_SCREENSHOTS");
mkdirSync(SHOTS, { recursive: true });

const ADMIN = { email: env("SEED_ADMIN_EMAIL"), password: env("SEED_ADMIN_PASSWORD") };
const CONSULTANT = { email: `smoke-consultant-${RUN}@smoke.test`, password: env("SMOKE_CONSULTANT_PASSWORD") };
const ABOUT_MARK = `AKK375 about ${RUN}`;

const record = (item, name, pass, detail = "") => {
  appendFileSync(RESULTS, `${JSON.stringify({ item, name, pass: Boolean(pass), detail: String(detail).slice(0, 300) })}\n`);
  console.log(`${pass ? "PASS" : "FAIL"} [${item}] ${name}${detail ? ` - ${detail}` : ""}`);
};

let shot = 0;
const check = async (item, name, page, fn) => {
  try {
    const out = await fn();
    record(item, name, out.pass, out.detail);
  } catch (err) {
    record(item, name, false, err instanceof Error ? err.message.split("\n")[0] : String(err));
  } finally {
    if (page) await page.screenshot({ path: `${SHOTS}/${String(++shot).padStart(2, "0")}-item${item}.png`, fullPage: true }).catch(() => {});
  }
};

// Signs in through the frontend origin (Next rewrites /api/auth to the
// backend), so the session cookie lands in this browser context.
const signIn = async (context, { email, password }) => {
  const res = await context.request.post(`${WEB}/api/auth/sign-in/email`, {
    data: { email, password },
    headers: { Origin: WEB },
  });
  if (res.status() !== 200) throw new Error(`sign-in via the frontend -> HTTP ${res.status()}`);
};

// The area guard renders <div role="alert"> with "403" for a denied user;
// otherwise the area nav and its content. Waits until one of them shows.
const areaState = async (page, url) => {
  await page.goto(`${WEB}${url}`, { waitUntil: "domcontentloaded" });
  const forbidden = page.getByRole("alert").filter({ hasText: "403" });
  const nav = page.locator('a[href="/dashboard/site-content/blog"]').first();
  await forbidden.or(nav).first().waitFor({ state: "visible", timeout: 30_000 });
  // The page editor may show a 403 inside an allowed area: give it time to load.
  await page.waitForLoadState("networkidle").catch(() => {});
  return { forbidden: await forbidden.isVisible(), nav: await nav.isVisible(), url: page.url() };
};

const browser = await chromium.launch();
try {
  // ---- admin: the "Site İçeriği" tab
  const adminCtx = await browser.newContext({ locale: "tr-TR" });
  await adminCtx.addCookies([{ name: "NEXT_LOCALE", value: "tr", url: WEB }]);
  await signIn(adminCtx, ADMIN);
  const admin = await adminCtx.newPage();

  await check(2, "UI admin: Site İçeriği tab opens (no 403)", admin, async () => {
    const s = await areaState(admin, "/dashboard/site-content");
    return { pass: !s.forbidden && s.nav, detail: `forbidden=${s.forbidden}, nav=${s.nav}` };
  });
  await check(2, "UI admin: page editor for about shows the saved edit", admin, async () => {
    const s = await areaState(admin, "/dashboard/site-content/pages/about");
    let found = false;
    for (let i = 0; i < 30 && !found; i++) {
      found = await admin.evaluate(
        (mark) => [...document.querySelectorAll("input, textarea")].some((el) => el.value.includes(mark)) || document.body.innerText.includes(mark),
        ABOUT_MARK,
      );
      if (!found) await admin.waitForTimeout(500);
    }
    return { pass: !s.forbidden && found, detail: `forbidden=${s.forbidden}, edit ${found ? "shown" : "not shown"}` };
  });
  await check(2, "UI admin: legal page editor opens for admin", admin, async () => {
    const s = await areaState(admin, "/dashboard/site-content/pages/impressum");
    return { pass: !s.forbidden, detail: `forbidden=${s.forbidden}` };
  });

  // The switch is on after the API phase; turn it off for the 403 check.
  const adminCookie = (await adminCtx.cookies(WEB)).map((c) => `${c.name}=${c.value}`).join("; ");
  const setPermission = async (value) => {
    const res = await fetch(`${API}/api/v1/consultants/${process.env.SMOKE_CONSULTANT_ID}/content-permission`, {
      method: "PATCH",
      headers: { Origin: WEB, Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ canManageContent: value }),
    });
    if (res.status !== 200) throw new Error(`content-permission ${value} -> HTTP ${res.status}`);
  };

  // ---- consultant: 403 -> switch on -> allowed, legal pages 403
  const consCtx = await browser.newContext({ locale: "tr-TR" });
  await consCtx.addCookies([{ name: "NEXT_LOCALE", value: "tr", url: WEB }]);
  await signIn(consCtx, CONSULTANT);
  const cons = await consCtx.newPage();

  await setPermission(false);
  await check(4, "UI consultant, switch off: admin URL shows 403", cons, async () => {
    const s = await areaState(cons, "/dashboard/site-content");
    return { pass: s.forbidden && !s.nav, detail: `forbidden=${s.forbidden}, nav=${s.nav}` };
  });
  await check(4, "UI consultant, switch off: direct page-editor URL shows 403", cons, async () => {
    const s = await areaState(cons, "/dashboard/site-content/pages/about");
    return { pass: s.forbidden && !s.nav, detail: `forbidden=${s.forbidden}, nav=${s.nav}` };
  });

  await setPermission(true);
  await check(4, "UI consultant, switch on: Site İçeriği opens", cons, async () => {
    const s = await areaState(cons, "/dashboard/site-content");
    return { pass: !s.forbidden && s.nav, detail: `forbidden=${s.forbidden}, nav=${s.nav}` };
  });
  for (const key of ["impressum", "datenschutz", "agb"]) {
    await check(4, `UI consultant, switch on: legal page ${key} shows 403`, cons, async () => {
      const s = await areaState(cons, `/dashboard/site-content/pages/${key}`);
      return { pass: s.forbidden, detail: `forbidden=${s.forbidden}` };
    });
  }
} catch (err) {
  record("phase:ui", "UI phase crashed", false, err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await browser.close();
}
