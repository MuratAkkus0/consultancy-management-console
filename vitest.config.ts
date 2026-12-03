import { defineConfig, configDefaults } from "vitest/config";
import { config } from "dotenv";

config();

export default defineConfig({
  test: {
    environment: "node",
    // Route specs fire hundreds of requests at one app instance; the default
    // API limit (100/min per IP) would answer them with 429.
    env: { RATE_LIMIT_MAX: "100000" },
    // Build output and agent worktrees contain copies of the specs.
    exclude: [
      ...configDefaults.exclude,
      "dist/**",
      ".claude/**",
      ".paperclip/**",
      ".paperclip-repositories/**",
    ],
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
      ],
      reporter: ["text", "text-summary", "json-summary", "html"],
    },
  },
});
