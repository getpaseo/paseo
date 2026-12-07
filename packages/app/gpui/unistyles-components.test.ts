import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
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
        `,
      }));
    },
  };

  const { outputFiles } = await build({
    stdin: {
      contents: `
        import React from "react";
        import * as Native from "react-native";
        import {
          StyleSheet,
          UnistylesProvider,
          UnistylesRuntime,
          __resolveStyle,
          getUnistylesStats,
          useUnistyles,
          withUnistyles,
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
    external: ["jsdom"],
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

  test("UnistylesProvider keeps root listeners at 2, fast-paths plain primitives, and refreshes styled components", async () => {
    const out = await runAdapterModuleProbe(`
      const { JSDOM } = require("jsdom");
      const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
      global.window = dom.window;
      global.document = dom.window.document;
      const { createRoot } = require("react-dom/client");
      const { flushSync } = require("react-dom");

      StyleSheet.configure({
        themes: {
          dark: { colors: { bg: "#111111", fg: "#eeeeee", accent: "#3b82f6" } },
          light: { colors: { bg: "#ffffff", fg: "#111111", accent: "#1d4ed8" } },
        },
        breakpoints: { xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      const themeStyles = StyleSheet.create((theme) => ({
        box: { backgroundColor: theme.colors.bg },
        pad: { padding: { xs: 6, md: 18 } },
        btn: (active) => ({ borderColor: active ? theme.colors.accent : theme.colors.fg }),
      }));
      const staticStyles = StyleSheet.create({ fixed: { flex: 1 } });
      const savedPad = themeStyles.pad;

      const renders = { plain: 0, themedOnly: 0, responsive: 0, mapped: 0, hook: 0, fnStyle: 0 };
      const plainArrayStyle = [staticStyles.fixed, { padding: 4 }];
      let receivedPlainStyle = null;
      let createElementPassedSameProps = false;
      const origCreateElement = React.createElement;
      let latestThemedStyle = null;
      let latestResponsiveStyle = null;
      let latestMappedColor = null;
      let latestHookTheme = null;
      let latestFnStyleEval = null;
      const plainRef = React.createRef();

      const RawBox = React.memo(function RawBox(props) {
        if (props["data-kind"] === "plain") {
          renders.plain += 1;
          receivedPlainStyle = props.style;
        } else if (props["data-kind"] === "themed") {
          renders.themedOnly += 1;
          latestThemedStyle = props.style;
        } else if (props["data-kind"] === "responsive") {
          renders.responsive += 1;
          latestResponsiveStyle = props.style;
        } else if (props["data-kind"] === "fn") {
          renders.fnStyle += 1;
          latestFnStyleEval = props.style({ hovered: true });
        }
        return origCreateElement("div", { ref: props.ref, "data-kind": props["data-kind"] });
      });

      const ThemedBox = withUnistyles(RawBox);
      const SpyPlainBox = function SpyPlainBox(props) {
        React.createElement = (type, p, ...rest) => {
          if (type === RawBox) createElementPassedSameProps = p === props;
          return origCreateElement(type, p, ...rest);
        };
        try {
          return ThemedBox(props);
        } finally {
          React.createElement = origCreateElement;
        }
      };
      const MappedIcon = withUnistyles(
        function Icon({ color }) {
          renders.mapped += 1;
          latestMappedColor = color;
          return React.createElement("span");
        },
        (t) => ({ color: t.colors.accent }),
      );
      function HookUser() {
        renders.hook += 1;
        latestHookTheme = useUnistyles().theme.colors.bg;
        return React.createElement("span");
      }

      const PlainHost = React.memo(function PlainHost() {
        return React.createElement(SpyPlainBox, {
          "data-kind": "plain",
          style: plainArrayStyle,
          ref: plainRef,
        });
      });

      function Tree() {
        const memoArray = React.useMemo(() => [themeStyles.box], []);
        return React.createElement(
          UnistylesProvider,
          null,
          React.createElement(PlainHost),
          React.createElement(ThemedBox, { "data-kind": "themed", style: memoArray }),
          React.createElement(ThemedBox, { "data-kind": "responsive", style: savedPad }),
          React.createElement(ThemedBox, {
            "data-kind": "fn",
            style: ({ hovered }) => themeStyles.btn(hovered),
          }),
          React.createElement(MappedIcon),
          React.createElement(HookUser),
        );
      }

      const root = createRoot(document.getElementById("root"));
      flushSync(() => root.render(React.createElement(Tree)));

      const statsMounted = getUnistylesStats();
      const plainIdentityPreserved =
        createElementPassedSameProps && receivedPlainStyle === plainArrayStyle;
      const plainRefForwarded = plainRef.current !== null;
      const rendersInitial = { ...renders };

      // Same-breakpoint resize must trigger 0 re-renders across the entire tree.
      flushSync(() => Native.Dimensions.__emitResize(1400, 800));
      const rendersAfterSameBp = { ...renders };

      // Cross-breakpoint resize (1400 -> 480) updates responsive & mapped/hook/fn, NOT plain or themedOnly.
      flushSync(() => Native.Dimensions.__emitResize(480, 800));
      const rendersAfterCrossBp = { ...renders };
      const compactPad = latestResponsiveStyle.padding;

      // Theme change updates themedOnly, mapped, hook, fnStyle, NOT plain.
      flushSync(() => UnistylesRuntime.setTheme("light"));
      const rendersAfterTheme = { ...renders };
      const lightThemedBg = latestThemedStyle[0].backgroundColor;
      const lightMappedColor = latestMappedColor;
      const lightHookBg = latestHookTheme;
      const lightFnBorder = latestFnStyleEval.borderColor;

      // Standalone fallback without <UnistylesProvider> still reacts to theme updates.
      const standaloneContainer = document.createElement("div");
      document.body.appendChild(standaloneContainer);
      const standaloneRoot = createRoot(standaloneContainer);
      let standaloneBg = null;
      function StandaloneHook() {
        standaloneBg = useUnistyles().theme.colors.bg;
        return React.createElement("span");
      }
      let standaloneBoxStyle = null;
      const StandaloneBox = withUnistyles(function Inner(props) {
        standaloneBoxStyle = props.style;
        return React.createElement("div");
      });
      flushSync(() =>
        standaloneRoot.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(StandaloneHook),
            React.createElement(StandaloneBox, { style: themeStyles.box }),
          ),
        ),
      );
      const standaloneDarkBg = standaloneBg;
      const standaloneDarkBoxBg = standaloneBoxStyle.backgroundColor;
      flushSync(() => UnistylesRuntime.setTheme("dark"));
      const standaloneAfterDarkBg = standaloneBg;
      const standaloneAfterDarkBoxBg = standaloneBoxStyle.backgroundColor;

      flushSync(() => {
        root.unmount();
        standaloneRoot.unmount();
      });
      const statsUnmounted = getUnistylesStats();

      console.log(JSON.stringify({
        statsMounted,
        statsUnmounted,
        plainIdentityPreserved,
        plainRefForwarded,
        rendersInitial,
        rendersAfterSameBp,
        rendersAfterCrossBp,
        rendersAfterTheme,
        compactPad,
        lightThemedBg,
        lightMappedColor,
        lightHookBg,
        lightFnBorder,
        standaloneDarkBg,
        standaloneDarkBoxBg,
        standaloneAfterDarkBg,
        standaloneAfterDarkBoxBg,
      }));
    `);

    expect(out.statsMounted.totalListeners).toBe(2);
    expect(out.statsMounted.themeListeners).toBe(1);
    expect(out.statsMounted.breakpointListeners).toBe(1);
    expect(out.statsUnmounted.totalListeners).toBe(0);
    expect(out.plainIdentityPreserved).toBe(true);
    expect(out.plainRefForwarded).toBe(true);

    // Same-breakpoint resize triggers 0 re-renders anywhere.
    expect(out.rendersAfterSameBp).toEqual(out.rendersInitial);

    // Cross-breakpoint resize updates responsive/mapped/hook/fn, leaves plain and theme-only untouched.
    expect(out.rendersAfterCrossBp.plain).toBe(out.rendersInitial.plain);
    expect(out.rendersAfterCrossBp.themedOnly).toBe(out.rendersInitial.themedOnly);
    expect(out.rendersAfterCrossBp.responsive).toBe(out.rendersInitial.responsive + 1);
    expect(out.compactPad).toBe(6);

    // Theme change updates themedOnly, mapped, hook, fnStyle, leaves plain untouched.
    expect(out.rendersAfterTheme.plain).toBe(out.rendersInitial.plain);
    expect(out.rendersAfterTheme.themedOnly).toBe(out.rendersInitial.themedOnly + 1);
    expect(out.lightThemedBg).toBe("#ffffff");
    expect(out.lightMappedColor).toBe("#1d4ed8");
    expect(out.lightHookBg).toBe("#ffffff");
    expect(out.lightFnBorder).toBe("#1d4ed8");

    // Standalone rendering outside <UnistylesProvider> still reacts to theme updates.
    expect(out.standaloneDarkBg).toBe("#ffffff");
    expect(out.standaloneDarkBoxBg).toBe("#ffffff");
    expect(out.standaloneAfterDarkBg).toBe("#111111");
    expect(out.standaloneAfterDarkBoxBg).toBe("#111111");
  });
});
