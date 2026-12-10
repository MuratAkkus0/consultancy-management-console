import createHttpError from "http-errors";
import {
  db,
  studentLanguagesTable,
  studentProfilesTable,
  studentTargetCountriesTable,
  userConsentsTable,
} from "../../db/index.js";
import type { CreateOnboardingDto } from "./onboarding.types.js";
import {
  isForeignKeyViolation,
  isUniqueViolation,
} from "../../lib/service-helpers.js";
import { privacyNoticeContentHash } from "./privacy-notice.js";
import {
  passportColumns,
  publicPassportFields,
} from "../../lib/passport-number.js";

export const onboardingService = {
  create: async (userId: string, data: CreateOnboardingDto) => {
    const {
      gpa,
      languages,
      targetCountries,
      privacyNotice,
      passportNumber,
      ...rest
    } = data;

    try {
      return await db.transaction(async (tx) => {
        const [profile] = await tx
          .insert(studentProfilesTable)
          .values({
            ...rest,
            ...(passportNumber !== undefined &&
              passportColumns(passportNumber, userId)),
            userId,
            gpa: gpa === undefined ? undefined : String(gpa),
          })
          .returning();

        if (!profile) {
          throw createHttpError(500, "Could not create onboarding profile.");
        }

        if (languages.length) {
          await tx.insert(studentLanguagesTable).values(
            languages.map((language) => ({
              studenProfileId: profile.id,
              languageId: language.languageId,
              level: language.level,
              certificates: language.certificates,
            })),
          );
        }

        if (targetCountries.length) {
          await tx.insert(studentTargetCountriesTable).values(
            targetCountries.map((country) => ({
              studentProfileId: profile.id,
              countryId: country.countryId,
              priority: country.priority,
              notes: country.notes,
            })),
          );
        }

        // One acknowledgement record per intake, in the same transaction as
        // the profile: a failed or duplicate intake leaves no row behind.
        // ip_address/user_agent stay NULL on purpose (data minimisation).
        await tx.insert(userConsentsTable).values({
          userId,
          type: "data_processing",
          version: privacyNotice.version,
          contentHash: privacyNoticeContentHash(privacyNotice),
        });

        return publicPassportFields(profile);
      });
    } catch (err) {
      // A bad languageId/countryId fails the FK before any unique check.
      if (isForeignKeyViolation(err)) {
        throw createHttpError(422, "Invalid language or country.");
      }
      if (isUniqueViolation(err)) {
        throw createHttpError(409, "Onboarding already completed.");
      }
      throw err;
    }
  },
};
