import { transformSync } from "@babel/core";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

const GPUI_DIR = import.meta.dirname;
const previousNodeEnv = process.env.NODE_ENV;

// `react-native bundle --dev false` sets NODE_ENV=production and Metro's babel
// transformer reports the bundle platform as the caller.
function transformReleaseModule(source: string, filename = "../src/release-module.tsx"): string {
  process.env.NODE_ENV = "production";
  const result = transformSync(source, {
    filename: path.join(GPUI_DIR, filename),
    root: GPUI_DIR,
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
      "../src/release-module.ts",
    );

    expect(code).toMatch(/Platform\.OS\s*===\s*"macos"/);
  });

  test("still folds development globals in a release bundle", () => {
    const code = transformReleaseModule(
      "export const dev = __DEV__;\n",
      "../src/release-module.ts",
    );

    expect(code).toMatch(/dev\s*=\s*false/);
  });

  test("redirects react-native primitives under src to Unistyles component wrappers", () => {
    const code = transformReleaseModule(`
      import React from "react";
      import { Pressable, ScrollView, Text, View } from "react-native";
      export function Card() {
        return (
          <ScrollView>
            <Pressable>
              <View><Text>hi</Text></View>
            </Pressable>
          </ScrollView>
        );
      }
    `);

    expect(code).toContain("react-native-unistyles/components/native/View");
    expect(code).toContain("react-native-unistyles/components/native/Text");
    expect(code).toContain("react-native-unistyles/components/native/Pressable");
    expect(code).toContain("react-native-unistyles/components/native/ScrollView");
  });
});
