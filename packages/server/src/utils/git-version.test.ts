import { describe, expect, it } from "vitest";
import { isGitVersionAtLeast, parseGitVersion, readGitVersion } from "./git-version.js";

describe("parseGitVersion", () => {
  it.each([
    ["git version 2.53.0", { major: 2, minor: 53, patch: 0 }],
    ["git version 2.45.1.windows.1", { major: 2, minor: 45, patch: 1 }],
    ["git version 2.37.1 (Apple Git-137)", { major: 2, minor: 37, patch: 1 }],
    ["git version 2.41", { major: 2, minor: 41, patch: 0 }],
    ["unexpected output", null],
  ])("%s", (output, expected) => {
    expect(parseGitVersion(output)).toEqual(expected);
  });
});

describe("isGitVersionAtLeast", () => {
  it.each([
    [{ major: 2, minor: 41, patch: 0 }, [2, 41], true],
    [{ major: 2, minor: 40, patch: 9 }, [2, 41], false],
    [{ major: 3, minor: 0, patch: 0 }, [2, 41], true],
    [{ major: 1, minor: 99, patch: 0 }, [2, 41], false],
    [null, [2, 41], false],
  ] as const)("%j >= %j → %s", (version, min, expected) => {
    expect(isGitVersionAtLeast(version, min)).toBe(expected);
  });
});

describe("readGitVersion", () => {
  it("reads the installed Git version once", async () => {
    const version = await readGitVersion();
    expect(version?.major).toBeGreaterThanOrEqual(2);
    expect(readGitVersion()).toBe(readGitVersion());
  });
});
