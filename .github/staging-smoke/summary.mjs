// Turns the check results (JSON lines) into the per-item PASS/FAIL table in
// the job summary. Exits 1 if any item failed, has no checks, or a phase
// crashed.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const results = existsSync(process.env.SMOKE_RESULTS)
  ? readFileSync(process.env.SMOKE_RESULTS, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  : [];

const ITEMS = {
  1: "Migrations + seed twice; an admin edit survives the second seed",
  2: "Admin: page edit/publish/unpublish; blog post create + cover presigned POST + publish",
  3: "Public pages and blog show published content; draft missing from list, detail (404) and sitemap",
  4: "Consultant can_manage_content=false -> 403 (API + admin URL); switch on -> allowed, legal pages 403",
  5: "Frontend /sitemap.xml and /robots.txt -> 200 with expected content",
  6: "Backend stdout has no email or search= value (PII redaction)",
  H1: "GET /home -> 308/301 with Location: / (AKK-369)",
  H2: "GET /home?x=1 -> 308/301 with Location: /?x=1 (AKK-369)",
  H3: "/sitemap.xml has no /home entry and lists / (AKK-369)",
  H4: "/, /services, /pricing, /about, /contact, /blog -> 200 (AKK-369)",
  H5: "CMS home content row(s) kept in site_pages (read-only count) (AKK-369)",
};
const NOTES = {
  2: "Real S3 upload of the cover: **deferred to the production smoke** (no S3 endpoint override; no AWS credentials or spend here).",
};

const esc = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
let failed = false;
const rows = [];
for (const [item, title] of Object.entries(ITEMS)) {
  const checks = results.filter((r) => String(r.item) === item);
  const bad = checks.filter((r) => !r.pass);
  const pass = checks.length > 0 && bad.length === 0;
  if (!pass) failed = true;
  const evidence = checks.length === 0 ? "no checks ran" : `${checks.length - bad.length}/${checks.length} checks passed${bad.length ? `; failed: ${bad.map((b) => b.name).join("; ")}` : ""}`;
  rows.push(`| ${item} | ${esc(title)} | **${pass ? "PASS" : "FAIL"}** | ${esc(evidence)}${NOTES[item] ? `<br>${NOTES[item]}` : ""} |`);
}
const crashes = results.filter((r) => String(r.item).startsWith("phase:"));
if (crashes.length) failed = true;

const lines = [
  "## Site Content staging smoke (AKK-375)",
  "",
  `Backend \`${process.env.SMOKE_BACKEND_SHA}\` · Frontend \`${process.env.SMOKE_FRONTEND_SHA}\``,
  "",
  "| # | Check | Result | Evidence |",
  "|---|---|---|---|",
  ...rows,
  "",
  ...(crashes.length ? ["**Crashed phases:**", ...crashes.map((c) => `- ${c.item}: ${esc(c.detail)}`), ""] : []),
  "<details><summary>All checks</summary>",
  "",
  "| # | Check | Result | Detail |",
  "|---|---|---|---|",
  ...results.map((r) => `| ${r.item} | ${esc(r.name)} | ${r.pass ? "PASS" : "FAIL"} | ${esc(r.detail)} |`),
  "",
  "</details>",
  "",
];
const md = lines.join("\n");
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
process.exit(failed ? 1 : 0);
