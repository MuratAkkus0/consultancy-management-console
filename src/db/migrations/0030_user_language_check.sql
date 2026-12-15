-- Regional tags such as en-US or de-DE keep the language the user meant.
UPDATE "users" SET "preferred_language" = lower(left("preferred_language", 2)) WHERE "preferred_language" ~* '^(tr|en|de)[-_]' AND "preferred_language" NOT IN ('tr', 'en', 'de');--> statement-breakpoint
-- Free-text values (anything but tr/en/de) fall back to Turkish before the check.
UPDATE "users" SET "preferred_language" = 'tr' WHERE "preferred_language" IS NOT NULL AND "preferred_language" NOT IN ('tr', 'en', 'de');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_preferred_language_check" CHECK ("users"."preferred_language" IS NULL OR "users"."preferred_language" IN ('tr', 'en', 'de'));