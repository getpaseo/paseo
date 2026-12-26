import { describe, expect, it } from "vitest";

import { isNightlyVersion } from "./release-track";

describe("isNightlyVersion", () => {
  it("recognizes Nightly versions with or without a v prefix", () => {
    expect(isNightlyVersion("0.21.4-nightly.20261214.1")).toBe(true);
    expect(isNightlyVersion("v0.21.4-nightly.20261214.12")).toBe(true);
  });

  it("treats Stable, Beta and malformed versions as not Nightly", () => {
    expect(isNightlyVersion("0.21.4")).toBe(false);
    expect(isNightlyVersion("0.21.4-beta.1")).toBe(false);
    expect(isNightlyVersion("0.21.4-nightly.2026121.1")).toBe(false);
    expect(isNightlyVersion("0.21.4-nightly.20261214.0")).toBe(false);
    expect(isNightlyVersion("0.21.4-nightly")).toBe(false);
  });
});
