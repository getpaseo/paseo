import { describe, expect, it } from "vitest";
import {
  FORK_BUILD,
  formatForkBuild,
  formatVersionWithForkBuild,
  formatVersionWithOptionalForkBuild,
} from "./fork-build";

describe("fork build marker", () => {
  it("names the fork and its build number", () => {
    expect(formatForkBuild({ name: "djbclark", build: 2 })).toBe("djbclark fork 2");
  });

  it("exposes the current build", () => {
    expect(FORK_BUILD.name).toBe("djbclark");
    expect(FORK_BUILD.build).toBe(15);
    expect(formatForkBuild(FORK_BUILD)).toBe("djbclark fork 15");
  });

  it("appends the fork marker to UI version strings without duplicating it", () => {
    const marker = formatForkBuild(FORK_BUILD);
    expect(formatVersionWithForkBuild("v0.17.1")).toBe(`v0.17.1 · ${marker}`);
    expect(formatVersionWithForkBuild(`v0.17.1 · ${marker}`)).toBe(`v0.17.1 · ${marker}`);
    expect(formatVersionWithForkBuild("\u2014")).toBe(marker);
  });

  it("appends an advertised daemon forkBuild only when present", () => {
    expect(formatVersionWithOptionalForkBuild("v0.21.1", "djbclark fork 15")).toBe(
      "v0.21.1 · djbclark fork 15",
    );
    expect(formatVersionWithOptionalForkBuild("v0.21.1", null)).toBe("v0.21.1");
    expect(formatVersionWithOptionalForkBuild("v0.21.1", "   ")).toBe("v0.21.1");
  });
});
