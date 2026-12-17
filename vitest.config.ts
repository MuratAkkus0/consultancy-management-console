import { defineConfig, configDefaults } from "vitest/config";
import { config } from "dotenv";

config();

export default defineConfig({
  test: {
    environment: "node",
    // A stuck test fails fast with a name instead of hanging the CI job (AKK-871).
    testTimeout: 30_000,
    hookTimeout: 30_000,
    teardownTimeout: 10_000,
    // Route specs fire hundreds of requests at one app instance; the default
    // API limit (100/min per IP) would answer them with 429.
    env: {
      RATE_LIMIT_MAX: "100000",
      PASSPORT_REVEAL_LIMIT_PER_HOUR: "1000",
      // A fixed throw-away key (32 zero-ish bytes), test runs only.
      PASSPORT_ENC_KEY: Buffer.alloc(32, 7).toString("base64"),
    },
    // Build output and agent worktrees contain copies of the specs.
    exclude: [
      ...configDefaults.exclude,
      "dist/**",
      ".claude/**",
      ".paperclip/**",
      ".paperclip-repositories/**",
    ],
    // The *.db.spec.ts files share one Postgres and each migrates and
    // TRUNCATEs it, so they must not run in parallel. CI has no database and
    // keeps parallel files.
    fileParallelism: !process.env.TEST_DATABASE_URL,
    coverage: {
      provider: "v8",
      // Only TypeScript sources count; this keeps JSON snapshots, SQL and
      // stray files such as .DS_Store out of the report.
      include: ["src/**/*.ts"],
      exclude: [
        // Specs and shared test helpers are not production code.
        "src/**/*.spec.ts",
        "src/test/**",
        // Generated migration files and drizzle-kit metadata.
        "src/db/migrations/**",
        // Declarative drizzle table/relation definitions, no logic to test.
        "src/db/schema/**",
        // Type-only declarations (ambient .d.ts and exported types).
        "src/types/**",
        "src/**/*.types.ts",
        // Process bootstrap: opens the HTTP server, sockets and signal handlers.
        "src/server.ts",
        // One-shot job entry points and the demo seed (db-backed, covered by
        // *.db.spec.ts in CI's db-integration job, not by the unit run); the
        // demo-login rules in demo-login/core.ts stay covered.
        "src/jobs/seed-demo*.ts",
        "src/jobs/demo-seed/**",
        "src/jobs/demo-login.ts",
        "src/jobs/demo-login/real.ts",
      ],
      reporter: ["text", "text-summary", "json-summary", "html"],
      // CI gate (AKK-185): about 1-2 points under the level reached on
      // 2026-12-03 (lines 99.3, statements 99.3, functions 98.9, branches
      // 94.3). Raise them as coverage grows; never lower them to make a
      // change pass. Floor agreed in AKK-185: lines 60 / branches 45.
      thresholds: {
        lines: 98,
        statements: 98,
        functions: 97,
        branches: 92,
      },
    },
  },
});
