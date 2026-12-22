import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { transformSync } from "@babel/core";
import { parse } from "@babel/parser";
import { build } from "esbuild";
import { describe, expect, test } from "vitest";

const require = createRequire(import.meta.url);
const GPUI_DIR = import.meta.dirname;
const REPO_ROOT = path.resolve(GPUI_DIR, "../../..");

// The Unistyles Babel plugin previously rewrote `import { X } from "react-native"` to
// `react-native-unistyles/components/native/X`, and the GPUI Metro config sends
// every such path to this one adapter.
const ADAPTER = path.join(GPUI_DIR, "adapters/unistyles-components.js");
const NOT_REDIRECTED_FROM_REACT_NATIVE = new Set(["NativeText", "NativeView"]);
const TEXT_INPUT_STATE = path.join(
  GPUI_DIR,
  "node_modules/@react-native-gpui/core/src-gpui/Libraries/Components/TextInput/TextInputState.desktop.js",
);

function withoutFlowTypes(file: string): string {
  const stripped = transformSync(readFileSync(file, "utf8"), {
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: [["flow", { all: true }]] },
    plugins: [require.resolve("@babel/plugin-transform-flow-strip-types")],
  });
  if (!stripped?.code) throw new Error(`Could not strip Flow types from ${file}`);
  return stripped.code;
}

function unistylesWrappedComponents(): string[] {
  const unistylesRoot = path.dirname(require.resolve("react-native-unistyles/package.json"));
  return readdirSync(path.join(unistylesRoot, "components/native"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !NOT_REDIRECTED_FROM_REACT_NATIVE.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

function adapterExports(): Set<string> {
  const ast = parse(readFileSync(ADAPTER, "utf8"), { sourceType: "module" });
  const names = new Set<string>();
  for (const node of ast.program.body) {
    if (node.type !== "ExportNamedDeclaration" || node.declaration?.type !== "VariableDeclaration")
      continue;
    for (const declarator of node.declaration.declarations) {
      if (declarator.id.type === "Identifier") names.add(declarator.id.name);
    }
  }
  return names;
}

async function runAdapterModuleProbe(scriptBody: string) {
  const fakeRnPlugin = {
    name: "fake-react-native",
    setup(pluginBuild: {
      onResolve: (opts: { filter: RegExp }, cb: () => { path: string; namespace: string }) => void;
      onLoad: (
        opts: { filter: RegExp; namespace: string },
        cb: () => { contents: string; loader: "js" },
      ) => void;
    }) {
      pluginBuild.onResolve({ filter: /^react-native$/ }, () => ({
        path: "fake-react-native",
        namespace: "fake-rn",
      }));
      // The focus state is the runtime's own. Only the two calls it makes into
      // the renderer are stood in for.
      pluginBuild.onResolve({ filter: /\/TextInputState$/ }, () => ({
        path: TEXT_INPUT_STATE,
        namespace: "flow",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "flow" }, () => ({
        loader: "js",
        resolveDir: path.dirname(TEXT_INPUT_STATE),
        contents: withoutFlowTypes(TEXT_INPUT_STATE),
      }));
      pluginBuild.onResolve({ filter: /\/(codegenNativeCommands|RendererProxy)$/ }, () => ({
        path: "renderer",
        namespace: "renderer",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "renderer" }, () => ({
        loader: "js",
        contents: `
          export default () => ({ focus() {}, blur() {} });
          export const findNodeHandle = () => null;
        `,
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "fake-rn" }, () => ({
        loader: "js",
        contents: `
          let windowSize = { width: 1280, height: 800 };
          let colorScheme = "dark";
          const dimListeners = new Set();
          const appListeners = new Set();
          export const Dimensions = {
            get: () => ({ ...windowSize }),
            addEventListener: (_event, cb) => {
              dimListeners.add(cb);
              return { remove: () => dimListeners.delete(cb) };
            },
            __emitResize: (width, height) => {
              windowSize = { width, height };
              for (const cb of dimListeners) cb({ window: { ...windowSize } });
            },
          };
          export const Appearance = {
            getColorScheme: () => colorScheme,
            addChangeListener: (cb) => {
              appListeners.add(cb);
              return { remove: () => appListeners.delete(cb) };
            },
            __emitScheme: (next) => {
              colorScheme = next;
              for (const cb of appListeners) cb({ colorScheme: next });
            },
          };
          export const PixelRatio = { get: () => 2, getFontScale: () => 1 };
          export const StyleSheet = { create: (obj) => obj, hairlineWidth: 1 };
          export const TextInput = () => null;
          export const Animated = {};
        `,
      }));
    },
  };

  const { outputFiles } = await build({
    stdin: {
      contents: `
        import * as Native from "react-native";
        import {
          StyleSheet,
          UnistylesRuntime,
          __resolveStyle,
          getUnistylesStats,
        } from "./adapters/unistyles.js";

        ${scriptBody}
      `,
      resolveDir: GPUI_DIR,
      loader: "js",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    alias: {
      react: path.join(GPUI_DIR, "node_modules/react"),
    },
    nodePaths: [path.join(GPUI_DIR, "node_modules"), path.join(REPO_ROOT, "node_modules")],
    plugins: [fakeRnPlugin],
    define: { __DEV__: "false", "process.env.NODE_ENV": '"test"' },
  });

  const result = spawnSync(process.execPath, ["-"], {
    input: outputFiles[0].text,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`Probe failed (${result.status}):\n${result.stderr}\n${result.stdout}`);
  }
  return JSON.parse(result.stdout.trim());
}

test("the GPUI Unistyles adapter exports every component the Unistyles plugin redirects", () => {
  const wrapped = unistylesWrappedComponents();
  expect(wrapped).toContain("RefreshControl");
  const exported = adapterExports();
  expect(wrapped.filter((name) => !exported.has(name))).toEqual([]);
});

describe("GPUI Unistyles adapter", () => {
  test("publishes the focused text input as TextInput.State, as React Native does", async () => {
    const out = await runAdapterModuleProbe(`
      import { TextInput } from "./adapters/unistyles-components.js";
      import TextInputState from "react-native/Libraries/Components/TextInput/TextInputState";

      const composer = {};
      TextInputState.focusInput(composer);
      console.log(JSON.stringify({
        reportsComposer: TextInput.State.currentlyFocusedInput() === composer,
      }));
    `);

    expect(out.reportsComposer).toBe(true);
  });

  test("caches StyleSheet.create evaluations per (themeName, themeVersion, breakpoint) and invalidates on updateTheme/setTheme", async () => {
    const out = await runAdapterModuleProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { bg: "#111", surface1: "#222" }, fontSize: { base: 14 } },
          light: { colors: { bg: "#fff", surface1: "#eee" }, fontSize: { base: 14 } },
        },
        breakpoints: { xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      let evalCount = 0;
      const styles = StyleSheet.create((theme) => {
        evalCount += 1;
        return {
          card: { backgroundColor: theme.colors.bg, fontSize: theme.fontSize.base },
          fill: (key) => ({ backgroundColor: theme.colors[key] }),
          responsivePad: { padding: { xs: 8, md: 16 } },
        };
      });

      const firstCard = styles.card;
      const secondCard = styles.card;
      const firstFill = styles.fill("surface1");
      const secondFill = styles.fill("surface1");
      const evalsAfterRepeatedReads = evalCount;

      const statsBeforeInactiveUpdate = getUnistylesStats();
      UnistylesRuntime.updateTheme("light", (t) => ({
        ...t,
        colors: { ...t.colors, bg: "#fafafa" },
        fontSize: { base: 18 },
      }));
      const statsAfterInactiveUpdate = getUnistylesStats();
      const cardAfterInactiveUpdate = styles.card;

      UnistylesRuntime.setTheme("light");
      const lightCard = styles.card;
      const evalsAfterSetTheme = evalCount;

      UnistylesRuntime.updateTheme("light", (t) => ({
        ...t,
        colors: { ...t.colors, bg: "#f0f0f0" },
        fontSize: { base: 20 },
      }));
      const updatedLightCard = styles.card;

      const revBeforeNoop = getUnistylesStats().themeRevision;
      UnistylesRuntime.setTheme("light");
      const revAfterNoop = getUnistylesStats().themeRevision;

      console.log(JSON.stringify({
        sameCardIdentity: firstCard === secondCard,
        sameFillIdentity: firstFill === secondFill,
        evalsAfterRepeatedReads,
        sameCardAfterInactiveUpdate: firstCard === cardAfterInactiveUpdate,
        inactiveUpdateChangedRev: statsAfterInactiveUpdate.themeRevision !== statsBeforeInactiveUpdate.themeRevision,
        lightCard,
        evalsAfterSetTheme,
        updatedLightCard,
        sameRevOnNoopSetTheme: revBeforeNoop === revAfterNoop,
      }));
    `);

    expect(out.sameCardIdentity).toBe(true);
    expect(out.sameFillIdentity).toBe(true);
    expect(out.evalsAfterRepeatedReads).toBe(1);
    expect(out.sameCardAfterInactiveUpdate).toBe(true);
    expect(out.inactiveUpdateChangedRev).toBe(false);
    expect(out.lightCard).toEqual({ backgroundColor: "#fafafa", fontSize: 18 });
    expect(out.evalsAfterSetTheme).toBe(2);
    expect(out.updatedLightCard).toEqual({ backgroundColor: "#f0f0f0", fontSize: 20 });
    expect(out.sameRevOnNoopSetTheme).toBe(true);
  });

  test("gates window resize notifications to breakpoint transitions and keeps theme revision unchanged", async () => {
    const out = await runAdapterModuleProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { bg: "#111" } },
          light: { colors: { bg: "#fff" } },
        },
        breakpoints: { xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      let evalCount = 0;
      const responsiveStyles = StyleSheet.create((theme) => {
        evalCount += 1;
        return { box: { backgroundColor: theme.colors.bg, padding: { xs: 6, md: 18 } } };
      });

      // Trigger initial evaluation at 1280px (xl).
      const initialPad = responsiveStyles.box.padding;
      const beforeSameBp = getUnistylesStats();

      // Resizing within the same breakpoint ("xl": 1200..1440) must not bump breakpointRevision or re-evaluate.
      Native.Dimensions.__emitResize(1200, 800);
      Native.Dimensions.__emitResize(1440, 900);
      Native.Dimensions.__emitResize(1320, 850);
      const afterSameBp = getUnistylesStats();
      const evalsAfterSameBp = evalCount;

      // Crossing from xl (1320) -> xs (480) bumps breakpointRevision only and updates responsive styles.
      Native.Dimensions.__emitResize(480, 800);
      const afterCrossBp = getUnistylesStats();
      const compactPad = responsiveStyles.box.padding;

      console.log(JSON.stringify({
        initialPad,
        beforeSameBp,
        afterSameBp,
        evalsAfterSameBp,
        afterCrossBp,
        compactPad,
        evalsAfterCrossBp: evalCount,
      }));
    `);

    expect(out.initialPad).toBe(18);
    expect(out.afterSameBp.breakpointRevision).toBe(out.beforeSameBp.breakpointRevision);
    expect(out.afterSameBp.themeRevision).toBe(out.beforeSameBp.themeRevision);
    expect(out.evalsAfterSameBp).toBe(1);
    expect(out.afterCrossBp.breakpointRevision).toBe(out.beforeSameBp.breakpointRevision + 1);
    expect(out.afterCrossBp.themeRevision).toBe(out.beforeSameBp.themeRevision);
    expect(out.afterCrossBp.breakpoint).toBe("xs");
    expect(out.compactPad).toBe(6);
    expect(out.evalsAfterCrossBp).toBe(2);
  });

  test("refreshes module-saved style references across breakpoint and theme updates via __resolveStyle", async () => {
    const out = await runAdapterModuleProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { track: "#222", arc: "#3b82f6" }, borderRadius: { md: 6 } },
          light: { colors: { track: "#ddd", arc: "#1d4ed8" }, borderRadius: { md: 8 } },
        },
        breakpoints: { xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      const styles = StyleSheet.create((theme) => ({
        large: { width: { xs: 44, md: 32 }, height: { xs: 44, md: 32 }, borderRadius: theme.borderRadius.md },
        badge: (active) => ({ borderColor: active ? theme.colors.arc : theme.colors.track }),
      }));

      // Emulate module-scope capture like headerIconSlotStyle.slot = iconButtonChromeFrameStyle("large").
      const savedSlot = styles.large;
      const savedBadge = styles.badge(true);
      const savedArray = [savedSlot, savedBadge];

      const wideInitial = __resolveStyle(savedArray);

      Native.Dimensions.__emitResize(480, 800);
      UnistylesRuntime.setTheme("light");
      const compactLight = __resolveStyle(savedArray);

      Native.Dimensions.__emitResize(1280, 800);
      const wideLight = __resolveStyle(savedSlot);

      const plainStyle = { flex: 1 };
      const untouchedPlain = __resolveStyle(plainStyle);

      console.log(JSON.stringify({
        wideInitial: wideInitial[0],
        wideInitialBadge: wideInitial[1],
        compactLight: compactLight[0],
        compactLightBadge: compactLight[1],
        wideLight,
        samePlainIdentity: plainStyle === untouchedPlain,
      }));
    `);

    expect(out.wideInitial).toEqual({ width: 32, height: 32, borderRadius: 6 });
    expect(out.wideInitialBadge).toEqual({ borderColor: "#3b82f6" });
    expect(out.compactLight).toEqual({ width: 44, height: 44, borderRadius: 8 });
    expect(out.compactLightBadge).toEqual({ borderColor: "#1d4ed8" });
    expect(out.wideLight).toEqual({ width: 32, height: 32, borderRadius: 8 });
    expect(out.samePlainIdentity).toBe(true);
  });

  test("invalidates cached sheets on Appearance colorScheme and setAdaptiveThemes updates", async () => {
    const out = await runAdapterModuleProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { bg: "#111111" } },
          light: { colors: { bg: "#ffffff" } },
        },
        breakpoints: { xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 },
        settings: { initialTheme: "dark", adaptiveThemes: true },
      });

      const styles = StyleSheet.create((t, rt) => ({
        card: { backgroundColor: t.colors.bg, opacity: rt.colorScheme === "light" ? 1 : 0.9 },
      }));

      const initial = styles.card;
      const statsBefore = getUnistylesStats();

      Native.Appearance.__emitScheme("light");
      const afterLightScheme = styles.card;
      const statsAfterLight = getUnistylesStats();

      UnistylesRuntime.setAdaptiveThemes(false);
      Native.Appearance.__emitScheme("dark");
      const afterManualDarkScheme = styles.card;

      UnistylesRuntime.setAdaptiveThemes(true);
      const afterReenableAdaptive = styles.card;

      console.log(JSON.stringify({
        initial,
        afterLightScheme,
        revBumped: statsAfterLight.themeRevision > statsBefore.themeRevision,
        afterManualDarkScheme,
        afterReenableAdaptive,
      }));
    `);

    expect(out.initial).toEqual({ backgroundColor: "#111111", opacity: 0.9 });
    expect(out.afterLightScheme).toEqual({ backgroundColor: "#ffffff", opacity: 1 });
    expect(out.revBumped).toBe(true);
    expect(out.afterManualDarkScheme).toEqual({ backgroundColor: "#ffffff", opacity: 0.9 });
    expect(out.afterReenableAdaptive).toEqual({ backgroundColor: "#111111", opacity: 0.9 });
  });
});
