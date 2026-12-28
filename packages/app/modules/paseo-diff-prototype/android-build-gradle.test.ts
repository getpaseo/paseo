import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const { FDROID_ABI_VERSION_CODE_SUFFIXES } = require("../../native-release-version");

const BUILD_GRADLE_PATH = resolve(__dirname, "android/build.gradle");

describe("paseo-diff-prototype android/build.gradle", () => {
  it("reads reactNativeArchitectures safely and filters cmake ABIs", () => {
    const source = readFileSync(BUILD_GRADLE_PATH, "utf8");

    expect(source).toContain('findProperty("reactNativeArchitectures")');
    expect(source).toContain('.split(",")');
    expect(source).toContain(".collect { it.trim() }");
    expect(source).toContain(".findAll { !it.isEmpty() }");

    for (const abi of Object.keys(FDROID_ABI_VERSION_CODE_SUFFIXES)) {
      expect(source).toContain(`"${abi}"`);
    }

    expect(source).toMatch(
      /defaultConfig\s*\{[\s\S]*externalNativeBuild\s*\{[\s\S]*cmake\s*\{[\s\S]*abiFilters\s*\(\*reactNativeArchitectures\(\)\)/,
    );
  });
});
