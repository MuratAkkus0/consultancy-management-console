import { describe, expect, it } from "vitest";
import { isLocale, isValidLanguageInput } from "./locale.js";

describe("locale", () => {
  it("accepts tr, en and de only", () => {
    for (const l of ["tr", "en", "de"]) expect(isLocale(l)).toBe(true);
    for (const l of ["fr", "DE", "", "de-DE", 1, null, undefined])
      expect(isLocale(l)).toBe(false);
  });

  it("lets a missing language through but rejects an unsupported one", () => {
    expect(isValidLanguageInput(undefined)).toBe(true);
    expect(isValidLanguageInput(null)).toBe(true);
    expect(isValidLanguageInput("de")).toBe(true);
    expect(isValidLanguageInput("klingon")).toBe(false);
  });
});
