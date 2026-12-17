// AKK-809 (Aegis): every consumer of the passport number is known. A new file
// that touches the column or the field must be added here on purpose, after
// checking that it uses the masked serializer (JSON, emails, files).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === "node_modules" || name === "migrations") return [];
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

const ALLOWED = new Set([
  "src/db/schema/student_profiles.ts",
  "src/jobs/passport-backfill.ts",
  "src/lib/logger.ts",
  "src/lib/passport-backfill.ts",
  "src/lib/passport-number.ts",
  "src/lib/service-helpers.ts",
  "src/modules/me/me.service.ts",
  "src/modules/me/me.validators.ts",
  "src/modules/onboarding/onboarding.service.ts",
  "src/modules/onboarding/onboarding.validators.ts",
  "src/modules/students/students.controller.ts",
  "src/modules/students/students.routes.ts",
  "src/modules/students/students.service.ts",
  "src/jobs/demo-seed/seed.ts",
]);

describe("passport number consumers", () => {
  it("no email template, export, file generator or other module reads the number", () => {
    const hits = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "scripts"))]
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".spec.ts"))
      .filter((f) =>
        /passport_?number(?!_?reveals)/i.test(readFileSync(f, "utf8")),
      )
      .map((f) => relative(ROOT, f))
      .filter((f) => !ALLOWED.has(f));
    expect(hits).toEqual([]);
  });
});
