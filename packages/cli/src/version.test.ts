import { describe, expect, it } from "vitest";
import { CLI_FORK_BUILD, formatCliVersionDisplay, resolveCliVersion } from "./version.js";

describe("CLI version display", () => {
  it("keeps resolveCliVersion as SemVer while formatting --version with the djbclark fork build", () => {
    expect(resolveCliVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(resolveCliVersion()).not.toContain("djbclark");
    expect(CLI_FORK_BUILD).toBe("djbclark fork 15");
    expect(formatCliVersionDisplay("0.21.1")).toBe("0.21.1 (djbclark fork 15)");
    expect(formatCliVersionDisplay("0.21.1 (djbclark fork 15)")).toBe("0.21.1 (djbclark fork 15)");
    expect(formatCliVersionDisplay("   ")).toBe("djbclark fork 15");
  });
});
