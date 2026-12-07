import { transformSync } from "@babel/core";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const GPUI_DIR = import.meta.dirname;
const previousNodeEnv = process.env.NODE_ENV;

// `react-native bundle --dev false` sets NODE_ENV=production and Metro's babel
// transformer reports the bundle platform as the caller.
function transformReleaseModule(source: string): string {
  process.env.NODE_ENV = "production";
  const result = transformSync(source, {
    filename: path.join(GPUI_DIR, "../src/release-module.ts"),
    configFile: path.join(GPUI_DIR, "babel.config.js"),
    caller: { name: "metro", bundler: "metro", platform: "desktop" } as never,
    babelrc: false,
  });
  return result?.code ?? "";
}

afterEach(() => {
  process.env.NODE_ENV = previousNodeEnv;
});

describe("GPUI release babel config", () => {
  test("keeps Platform.OS a runtime read so one bundle serves macOS, Linux and Windows", () => {
    const code = transformReleaseModule(
      'import { Platform } from "react-native";\nexport const isMac = Platform.OS === "macos";\n',
    );

    expect(code).toMatch(/Platform\.OS\s*===\s*"macos"/);
  });

  test("still folds development globals in a release bundle", () => {
    const code = transformReleaseModule("export const dev = __DEV__;\n");

    expect(code).toMatch(/dev\s*=\s*false/);
  });
});
