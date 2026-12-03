import { describe, expect, it } from "vitest";

// AKK-242: deliberately failing test to prove CI turns red. Never merge.
describe("AKK-242 CI red demo", () => {
  it("fails on purpose so the failing test shows up in the CI log", () => {
    expect(1 + 1).toBe(3);
  });
});
