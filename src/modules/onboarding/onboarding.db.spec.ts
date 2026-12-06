// Integration test against a real Postgres (AKK-541, fix-plan §3 F4 test 4).
// CI has no database in the build job, so this file is skipped unless
// TEST_DATABASE_URL is set. It migrates and TRUNCATES that database, so it
// refuses anything that is not on localhost.
//
//   TEST_DATABASE_URL=postgresql://test@localhost:55432/akk_test npm test
//
// Checks that one intake writes exactly one user_consents row with IP and user
// agent NULL, that a repeated intake adds none, and that anonymisation
// removes the row.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as DbModule from "../../db/index.js";
import type { onboardingService as OnboardingService } from "./onboarding.service.js";
import type { anonymizeUser as AnonymizeFn } from "../../lib/service-helpers.js";
import type { CreateOnboardingDto } from "./onboarding.types.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const isLocal = (url: string) =>
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

const intake = {
  nationality: "TR",
  currentEducationLevel: "bachelor",
  targetEducationLevel: "master",
  countryOfResidence: "TR",
  targetPrograms: [],
  languages: [],
  targetCountries: [],
  isDataProcessingAccepted: true,
  privacyNotice: {
    version: "2026-12-06",
    locale: "en",
    url: "https://agency.example/privacy",
  },
} satisfies CreateOnboardingDto;

describe.skipIf(!TEST_DATABASE_URL)(
  "intake acknowledgement record (Postgres)",
  () => {
    let db: typeof DbModule.db;
    let schema: typeof DbModule;
    let closeDb: () => Promise<void>;
    let onboardingService: typeof OnboardingService;
    let anonymizeUser: typeof AnonymizeFn;

    let studentId: string;

    const consentsOf = (userId: string) =>
      db
        .select()
        .from(schema.userConsentsTable)
        .where(eq(schema.userConsentsTable.userId, userId));

    beforeAll(async () => {
      if (!isLocal(TEST_DATABASE_URL!)) {
        throw new Error("TEST_DATABASE_URL must point at localhost");
      }
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      vi.resetModules();

      schema = await import("../../db/index.js");
      db = schema.db;
      closeDb = schema.closeDb;

      const { migrate } = await import("drizzle-orm/node-postgres/migrator");
      await migrate(db, { migrationsFolder: "./src/db/migrations" });

      ({ onboardingService } = await import("./onboarding.service.js"));
      ({ anonymizeUser } = await import("../../lib/service-helpers.js"));
    }, 60_000);

    afterAll(async () => {
      await closeDb?.();
    });

    beforeEach(async () => {
      await db.execute(
        sql`TRUNCATE user_consents, student_profiles, s3_deletion_queues, users CASCADE`,
      );
      studentId = randomUUID();
      await db.insert(schema.users).values({
        id: studentId,
        name: "Test Student",
        firstName: "Test",
        lastName: "Student",
        email: `${studentId}@example.test`,
        role: "student",
      });
    });

    it("writes exactly one data_processing row with IP and user agent NULL", async () => {
      await onboardingService.create(studentId, intake);

      const rows = await consentsOf(studentId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: "data_processing",
        version: "2026-12-06",
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        acceptedAt: expect.any(Date),
        revokedAt: null,
        ipAddress: null,
        userAgent: null,
      });
    });

    it("a repeated intake is rejected and adds no second row", async () => {
      await onboardingService.create(studentId, intake);

      await expect(
        onboardingService.create(studentId, intake),
      ).rejects.toMatchObject({ status: 409 });

      expect(await consentsOf(studentId)).toHaveLength(1);
    });

    it("anonymisation deletes the row", async () => {
      await onboardingService.create(studentId, intake);

      await anonymizeUser(studentId, "student");

      expect(await consentsOf(studentId)).toHaveLength(0);
      const [{ count }] = (
        await db.execute<{ count: string }>(
          sql`select count(*)::text as count from user_consents`,
        )
      ).rows as [{ count: string }];
      expect(count).toBe("0");
    });
  },
);
