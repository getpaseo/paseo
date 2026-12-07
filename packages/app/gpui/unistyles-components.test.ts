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

// The Unistyles Babel plugin rewrites `import { X } from "react-native"` to
// `react-native-unistyles/components/native/X`, and the GPUI Metro config sends
// every such path to this one adapter. A component Unistyles wraps but the
// adapter does not export arrives as `undefined` and React throws
// "Element type is invalid" when it renders.
const ADAPTER = path.join(GPUI_DIR, "adapters/unistyles-components.js");

// NativeText and NativeView are reached only through
// `react-native/Libraries/...` imports, which the app does not use.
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

async function runAdapterProbe(scriptBody: string) {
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
        const { JSDOM } = require("jsdom");
        const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>");
        globalThis.window = dom.window;
        globalThis.document = dom.window.document;
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        import React, { act, forwardRef, memo } from "react";
        import { createRoot } from "react-dom/client";
        import * as Native from "react-native";
        import {
          StyleSheet,
          UnistylesProvider,
          UnistylesRuntime,
          __useStyleSubscription,
          getUnistylesStats,
          useUnistyles,
          withUnistyles,
        } from "./adapters/unistyles.js";

        const container = document.getElementById("root");
        const root = createRoot(container);

        ${scriptBody}

        act(() => {
          root.unmount();
        });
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
      "react-dom": path.join(REPO_ROOT, "node_modules/react-dom"),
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
    const out = await runAdapterProbe(`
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

  test("gates window resize notifications to breakpoint changes and shares 1 root subscription via UnistylesProvider", async () => {
    const out = await runAdapterProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { bg: "#111", fg: "#eee" }, fontSize: { base: 14 } },
          light: { colors: { bg: "#fff", fg: "#111" }, fontSize: { base: 16 } },
        },
        breakpoints: { xs: 0, sm: 576, md: 600, lg: 992, xl: 1200 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      let themeEvalCount = 0;
      const themeOnlyStyles = StyleSheet.create((theme) => {
        themeEvalCount += 1;
        return { box: { backgroundColor: theme.colors.bg, fontSize: theme.fontSize.base } };
      });

      let bpEvalCount = 0;
      const responsiveStyles = StyleSheet.create((theme) => {
        bpEvalCount += 1;
        return {
          box: {
            backgroundColor: theme.colors.bg,
            padding: { xs: 6, md: 18 },
          },
        };
      });

      let themeOnlyRenders = 0;
      let responsiveRenders = 0;
      let hookRenders = 0;
      let latestThemeBox = null;
      let latestResponsiveBox = null;
      let latestHookBp = null;

      const ThemeOnlyView = memo(function ThemeOnlyView() {
        __useStyleSubscription(themeOnlyStyles);
        themeOnlyRenders += 1;
        latestThemeBox = themeOnlyStyles.box;
        return React.createElement("div", { "data-bg": latestThemeBox.backgroundColor });
      });

      const ResponsiveView = memo(function ResponsiveView() {
        __useStyleSubscription(responsiveStyles);
        responsiveRenders += 1;
        latestResponsiveBox = responsiveStyles.box;
        return React.createElement("div", { "data-pad": latestResponsiveBox.padding });
      });

      const HookProbe = memo(function HookProbe() {
        const { rt } = useUnistyles();
        hookRenders += 1;
        latestHookBp = rt.breakpoint;
        return React.createElement("div", { "data-bp": latestHookBp });
      });

      act(() => {
        root.render(
          React.createElement(
            UnistylesProvider,
            null,
            Array.from({ length: 10 }, (_, i) => React.createElement(ThemeOnlyView, { key: i })),
            React.createElement(ResponsiveView),
            React.createElement(HookProbe),
          ),
        );
      });

      const statsAfterMount = getUnistylesStats();
      const rendersAfterMount = { themeOnlyRenders, responsiveRenders, hookRenders, themeEvalCount, bpEvalCount };

      // Same-breakpoint resizes (1280 -> 1200 -> 1440 -> 1320, all "xl") must emit ZERO notifications.
      act(() => {
        Native.Dimensions.__emitResize(1200, 800);
        Native.Dimensions.__emitResize(1440, 900);
        Native.Dimensions.__emitResize(1320, 850);
      });
      const rendersAfterSameBpResize = { themeOnlyRenders, responsiveRenders, hookRenders, themeEvalCount, bpEvalCount };

      // Breakpoint-crossing resize (1320 "xl" -> 480 "xs") updates ResponsiveView + HookProbe, NOT ThemeOnlyView.
      act(() => {
        Native.Dimensions.__emitResize(480, 800);
      });
      const rendersAfterCrossBp = { themeOnlyRenders, responsiveRenders, hookRenders, themeEvalCount, bpEvalCount };
      const compactPad = latestResponsiveBox.padding;
      const compactBp = latestHookBp;

      // Theme update updates ThemeOnlyView + ResponsiveView + HookProbe.
      act(() => {
        UnistylesRuntime.setTheme("light");
      });
      const lightBg = latestThemeBox.backgroundColor;
      const lightFont = latestThemeBox.fontSize;

      console.log(JSON.stringify({
        statsAfterMount,
        rendersAfterMount,
        rendersAfterSameBpResize,
        rendersAfterCrossBp,
        compactPad,
        compactBp,
        lightBg,
        lightFont,
      }));
    `);

    expect(out.statsAfterMount.totalListeners).toBe(2);
    expect(out.rendersAfterMount).toEqual({
      themeOnlyRenders: 10,
      responsiveRenders: 1,
      hookRenders: 1,
      themeEvalCount: 1,
      bpEvalCount: 1,
    });
    expect(out.rendersAfterSameBpResize).toEqual(out.rendersAfterMount);
    expect(out.rendersAfterCrossBp).toEqual({
      themeOnlyRenders: 10,
      responsiveRenders: 2,
      hookRenders: 2,
      themeEvalCount: 1,
      bpEvalCount: 2,
    });
    expect(out.compactPad).toBe(6);
    expect(out.compactBp).toBe("xs");
    expect(out.lightBg).toBe("#fff");
    expect(out.lightFont).toBe(16);
  });

  test("withUnistyles preserves mappings, uniProps, explicit override precedence, and ref forwarding", async () => {
    const out = await runAdapterProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { fg: "#eee", muted: "#888" } },
          light: { colors: { fg: "#111", muted: "#666" } },
        },
        breakpoints: { xs: 0, md: 600 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      const received = [];
      const Inner = forwardRef(function Inner(props, ref) {
        received.push({ keys: Object.keys(props).sort(), color: props.color, size: props.size, hasRef: Boolean(ref) });
        return React.createElement("span", { ref, "data-color": props.color, "data-size": String(props.size) });
      });
      const Themed = withUnistyles(Inner, (theme) => ({ color: theme.colors.fg, size: 14 }));
      const refObj = { current: null };

      act(() => {
        root.render(
          React.createElement(
            UnistylesProvider,
            null,
            React.createElement(Themed, {
              ref: refObj,
              uniProps: (theme, rt) => ({ color: theme.colors.muted, size: rt.breakpoint === "xs" ? 18 : 16 }),
            }),
          ),
        );
      });
      const initialColor = received.at(-1).color;
      const initialSize = received.at(-1).size;

      act(() => {
        UnistylesRuntime.setTheme("light");
      });
      const lightColor = received.at(-1).color;

      act(() => {
        Native.Dimensions.__emitResize(400, 700);
      });
      const xsSize = received.at(-1).size;

      console.log(JSON.stringify({
        initialColor,
        initialSize,
        lightColor,
        xsSize,
        refSet: Boolean(refObj.current),
        uniPropsStripped: !received[0].keys.includes("uniProps"),
      }));
    `);

    expect(out.initialColor).toBe("#888");
    expect(out.initialSize).toBe(16);
    expect(out.lightColor).toBe("#666");
    expect(out.xsSize).toBe(18);
    expect(out.refSet).toBe(true);
    expect(out.uniPropsStripped).toBe(true);
  });

  test("updates both imported track and arc colors when theme changes with a memoized status ring mounted", async () => {
    const out = await runAdapterProbe(`
      StyleSheet.configure({
        themes: {
          dark: { colors: { track: "#222222", arc: "#3b82f6" } },
          light: { colors: { track: "#dddddd", arc: "#1d4ed8" } },
        },
        breakpoints: { xs: 0, md: 600 },
        settings: { initialTheme: "dark", adaptiveThemes: false },
      });

      const rotatorStyles = Native.StyleSheet.create({
        rotator: { position: "absolute" },
      });
      const styles = StyleSheet.create((theme) => ({
        track: { borderColor: theme.colors.track },
        arc: { borderTopColor: theme.colors.arc },
      }));

      const StatusRingFrame = memo(function StatusRingFrame({ children }) {
        __useStyleSubscription(styles);
        return React.createElement(
          "div",
          null,
          React.createElement("div", { "data-testid": "track", "data-color": styles.track.borderColor }),
          children,
        );
      });

      const StatusRing = memo(function StatusRing() {
        __useStyleSubscription(styles);
        return React.createElement(
          StatusRingFrame,
          null,
          React.createElement(
            "div",
            { style: rotatorStyles.rotator },
            React.createElement("div", { "data-testid": "arc", "data-color": styles.arc.borderTopColor }),
          ),
        );
      });

      act(() => {
        root.render(React.createElement(UnistylesProvider, null, React.createElement(StatusRing)));
      });

      const readColors = () => ({
        track: container.querySelector('[data-testid="track"]').getAttribute("data-color"),
        arc: container.querySelector('[data-testid="arc"]').getAttribute("data-color"),
      });
      const darkColors = readColors();

      act(() => {
        UnistylesRuntime.setTheme("light");
      });
      const lightColors = readColors();

      console.log(JSON.stringify({ darkColors, lightColors }));
    `);

    expect(out.darkColors).toEqual({ track: "#222222", arc: "#3b82f6" });
    expect(out.lightColors).toEqual({ track: "#dddddd", arc: "#1d4ed8" });
  });
});
