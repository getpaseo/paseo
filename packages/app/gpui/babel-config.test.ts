import { transformSync } from "@babel/core";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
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

  test("keeps React Native primitives direct instead of wrapping every import in withUnistyles", () => {
    const code = transformReleaseModule(`
      import React from "react";
      import { Pressable, ScrollView, Text, View } from "react-native";
      import { StyleSheet } from "react-native-unistyles";
      const styles = StyleSheet.create((theme) => ({
        box: { backgroundColor: theme.colors.surface0 },
      }));
      export function Card() {
        return (
          <ScrollView>
            <Pressable style={styles.box}>
              <View><Text>hi</Text></View>
            </Pressable>
          </ScrollView>
        );
      }
    `);

    expect(code).not.toContain("react-native-unistyles/components/native/");
    expect(code).toContain('require("react-native")');
    expect(code).toContain("__useStyleSubscription");
  });

  test("subscribes components, memoized wrappers, custom hooks, and style-reading useMemo/useCallback", () => {
    const code = transformReleaseModule(`
      import React, { memo, forwardRef, useCallback, useMemo } from "react";
      import { View, Text } from "react-native";
      import { StyleSheet } from "react-native-unistyles";

      const styles = StyleSheet.create((theme) => ({
        row: { backgroundColor: theme.colors.surface1 },
        active: { borderColor: theme.colors.accent },
      }));

      function renderBadge(label: string) {
        return <Text style={styles.row}>{label}</Text>;
      }

      export const MemoRow = memo(function MemoRow({ active, items }: { active: boolean; items: string[] }) {
        const rowStyle = useMemo(() => [styles.row, active && styles.active], [active]);
        const dataMemo = useMemo(() => items.filter(Boolean), [items]);
        const getStyle = useCallback(() => styles.active, []);
        return <View style={rowStyle}>{renderBadge(dataMemo.join(","))}{getStyle() ? null : null}</View>;
      });

      export const ArrowRow = forwardRef((_props, _ref) => <View style={styles.row} />);

      export function useRowStyle() {
        return useMemo(() => styles.row, []);
      }

      export function UnstyledHelper({ items }: { items: string[] }) {
        return <View>{items.map((item) => <Text key={item}>{item}</Text>)}</View>;
      }
    `);

    const subCalls = code.match(/__useStyleSubscription\)\(styles\)/g) ?? [];
    expect(subCalls).toHaveLength(3); // MemoRow, ArrowRow, useRowStyle (not renderBadge, not UnstyledHelper)
    expect(code).toMatch(
      /useMemo\)\(\(\)=>\s*\[styles\.row,\s*active&&styles\.active\],\s*\[active,\s*_gpuiStyleRev\d*\]\)/,
    );
    expect(code).toMatch(/useMemo\)\(\(\)=>\s*items\.filter\(Boolean\),\s*\[items\]\)/);
    expect(code).toMatch(/useCallback\)\(\(\)=>\s*styles\.active,\s*\[_gpuiStyleRev\d*\]\)/);
    expect(code).toMatch(/useMemo\)\(\(\)=>\s*styles\.row,\s*\[_gpuiStyleRev\d*\]\)/);
  });

  test("subscribes components importing shared stylesheets without importing react-native-unistyles", () => {
    const code = transformReleaseModule(`
      import React, { memo, useMemo } from "react";
      import { Text } from "react-native";
      import { syntaxTokenStyleFor } from "@/styles/syntax-token-styles";
      import { composerPillStyles } from "@/composer/pill-styles";

      export const CodeToken = memo(function CodeToken({ kind }: { kind: string }) {
        const pill = useMemo(() => [composerPillStyles.body], []);
        return <Text style={[syntaxTokenStyleFor(kind), pill]}>tok</Text>;
      });
    `);

    expect(code).toContain("__useStyleSubscription");
    expect(code).toMatch(/__useStyleSubscription\)\(.*composerPillStyles.*syntaxTokenStyleFor/);
    expect(code).toMatch(
      /useMemo\)\(\(\)=>\s*\[.*composerPillStyles\.body\],\s*\[_gpuiStyleRev\d*\]\)/,
    );
  });

  test("tracks arbitrarily named Unistyles sheets imported from local modules such as status-ring/frame", () => {
    const code = transformReleaseModule(
      `
      import React, { memo } from "react";
      import { Animated, View } from "react-native";
      import { StatusRingFrame, rotatorStyles, styles } from "@/components/status-ring/frame";

      export const StatusRing = memo(function StatusRing({ backdrop }: { backdrop?: string }) {
        return (
          <StatusRingFrame backdrop={backdrop}>
            <Animated.View style={rotatorStyles.rotator}>
              <View style={styles.arc} />
            </Animated.View>
          </StatusRingFrame>
        );
      });
    `,
      "../src/components/status-ring/index.tsx",
    );

    expect(code).toContain("__useStyleSubscription");
    expect(code).toMatch(
      /__useStyleSubscription\)\(.*\.styles\b|__useStyleSubscription\)\(styles\)/,
    );
    expect(code).not.toContain("rotatorStyles)");
  });

  test("subscribes and resolves saved module-level styles such as headerIconSlotStyle across imports", () => {
    const code = transformReleaseModule(
      `
      import React from "react";
      import { View } from "react-native";
      import { headerIconSlotStyle } from "./header-toggle-button";

      export function HeaderIconBadge({ children }: { children: React.ReactNode }) {
        return <View style={headerIconSlotStyle.slot}>{children}</View>;
      }
    `,
      "../src/components/headers/header-icon-badge.tsx",
    );

    expect(code).toContain("__useStyleSubscription");
    expect(code).toContain("__resolveStyle");
    expect(code).toMatch(/__useStyleSubscription\)\(.*headerIconSlotStyle/);
    expect(code).toMatch(/__resolveStyle\)\(.*headerIconSlotStyle\.slot\)/);
  });

  test("invalidates re-exported stylesheet cache in the same process when the underlying stylesheet changes", () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "paseo-babel-reexport-"));
    try {
      const baseFile = path.join(tmpRoot, "base.ts");
      const reexportFile = path.join(tmpRoot, "reexport.ts");
      const consumerFile = path.join(tmpRoot, "consumer.tsx");
      const consumerSource = `
        import React from "react";
        import { View } from "react-native";
        import { cardStyles } from "./reexport";
        export function CardView() {
          return <View style={cardStyles.box} />;
        }
      `;

      writeFileSync(
        baseFile,
        `import { StyleSheet } from "react-native";\nexport const cardStyles = StyleSheet.create({ box: { flex: 1 } });\n`,
      );
      writeFileSync(reexportFile, `export { cardStyles } from "./base";\n`);
      writeFileSync(consumerFile, consumerSource);

      const pluginPath = path.join(GPUI_DIR, "babel-unistyles-plugin.js");
      const runTransform = () =>
        transformSync(consumerSource, {
          filename: consumerFile,
          babelrc: false,
          configFile: false,
          presets: [[require.resolve("babel-preset-expo"), { unstable_transformImportMeta: true }]],
          plugins: [[pluginPath, { root: tmpRoot }]],
        })?.code ?? "";

      const first = runTransform();
      expect(first).not.toContain("__useStyleSubscription");

      writeFileSync(
        baseFile,
        `import { StyleSheet } from "react-native-unistyles";\nexport const cardStyles = StyleSheet.create((t) => ({ box: { backgroundColor: t.colors.bg } }));\n`,
      );
      const future = new Date(Date.now() + 5_000);
      utimesSync(baseFile, future, future);

      const second = runTransform();
      expect(second).toContain("__useStyleSubscription");
      expect(second).toMatch(/__useStyleSubscription\)\(.*cardStyles/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("tracks StyleSheet.create expressions wrapped in TypeScript casts such as the real composer and autocomplete", () => {
    const composerPath = "../src/composer/input/input.tsx";
    const composerCode = transformReleaseModule(
      readFileSync(path.join(GPUI_DIR, composerPath), "utf8"),
      composerPath,
    );
    expect(composerCode).toContain("__useStyleSubscription");
    expect(composerCode).toMatch(/__useStyleSubscription\)\(.*styles\)/);
    expect(composerCode).toMatch(/styles\.inputWrapper.*\[[^\]]*_gpuiStyleRev/);

    const autocompletePath = "../src/components/ui/autocomplete.tsx";
    const autocompleteCode = transformReleaseModule(
      readFileSync(path.join(GPUI_DIR, autocompletePath), "utf8"),
      autocompletePath,
    );
    expect(autocompleteCode).toContain("__useStyleSubscription");
    expect(autocompleteCode).toMatch(/__useStyleSubscription\)\(.*styles\)/);
  });

  test("leaves plain non-unistyles files untouched", () => {
    const code = transformReleaseModule(`
      import React from "react";
      import { View, Text, StyleSheet } from "react-native";
      const styles = StyleSheet.create({ box: { flex: 1 } });
      export function Plain() {
        return <View style={styles.box}><Text>ok</Text></View>;
      }
    `);

    expect(code).not.toContain("__useStyleSubscription");
    expect(code).not.toContain("react-native-unistyles");
  });
});
