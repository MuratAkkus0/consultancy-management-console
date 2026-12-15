// Languages the product supports for a user's interface and e-mails.
export const SUPPORTED_LOCALES = ["tr", "en", "de"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const isLocale = (value: unknown): value is Locale =>
  typeof value === "string" &&
  (SUPPORTED_LOCALES as readonly string[]).includes(value);

// A missing language is fine (the DB default applies); a present one must be supported.
export const isValidLanguageInput = (value: unknown): boolean =>
  value === undefined || value === null || isLocale(value);
