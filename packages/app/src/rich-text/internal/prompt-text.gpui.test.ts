import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { darkTheme, lightTheme } from "@/styles/theme";

const require = createRequire(import.meta.url);
const REACT_PATH = require.resolve("react");
const REACT_JSX_RUNTIME_PATH = require.resolve("react/jsx-runtime");
const APP_DIR = path.resolve(import.meta.dirname, "../../..");
const GPUI_DIR = path.join(APP_DIR, "gpui");
const ADAPTER_UNISTYLES = path.join(GPUI_DIR, "adapters/unistyles.js");
const PROMPT_TEXT_GPUI = path.join(import.meta.dirname, "prompt-text.gpui.tsx");
const CHAT_FIND_SURFACE_GPUI = path.join(
  APP_DIR,
  "src/agent-stream/chat-find/surface/index.gpui.tsx",
);
const CHAT_FIND_SELECTION = path.join(APP_DIR, "src/agent-stream/chat-find/selection.ts");
const THEME_FILE = path.join(APP_DIR, "src/styles/theme.ts");

interface CapturedProps {
  textColor?: string;
  fontSize?: number;
  lineHeight?: number;
  fontFamily?: string;
  filePillBackgroundColor?: string;
  accentPillTextColor?: string;
  style?: Record<string, unknown>;
}

interface ProbeOutput {
  parentRenders: number;
  initialSingle: CapturedProps;
  afterDarkSingle: CapturedProps;
  afterFontUpdateSingle: CapturedProps;
  initialArray: CapturedProps;
  afterDarkArray: CapturedProps;
}

interface ChatFindProbeOutput {
  initialHasPromptView: boolean;
  initialTokensCount: number;
  searchingHasPromptView: boolean;
  countWhileSearching: number | null;
  activeHighlightedText: string | null;
  activeRegion: { rowId: string; top: number; height: number } | null;
  restoredHasPromptView: boolean;
  restoredTokensCount: number;
  restoredTextColor: string | undefined;
}

function createGpuiProbePlugin() {
  return {
    name: "gpui-prompt-text-probe",
    setup(pluginBuild: {
      onResolve: (
        opts: { filter: RegExp },
        cb: (args: { path: string }) => { path: string; namespace?: string } | null,
      ) => void;
      onLoad: (
        opts: { filter: RegExp; namespace: string },
        cb: () => { contents: string; loader: "js"; resolveDir?: string },
      ) => void;
    }) {
      pluginBuild.onResolve({ filter: /^react-native-unistyles$/ }, () => ({
        path: ADAPTER_UNISTYLES,
      }));
      pluginBuild.onResolve({ filter: /^react-native$/ }, () => ({
        path: "gpui-rn",
        namespace: "gpui-rn",
      }));
      pluginBuild.onResolve({ filter: /paseo-rich-prompt\/src$/ }, () => ({
        path: "gpui-rich-prompt",
        namespace: "gpui-rich-prompt",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "gpui-rn" }, () => ({
        loader: "js",
        resolveDir: APP_DIR,
        contents: `
          import React from "react";
          export const Dimensions = {
            get: () => ({ width: 1280, height: 800 }),
            addEventListener: () => ({ remove() {} }),
          };
          export const PixelRatio = { get: () => 2, getFontScale: () => 1 };
          export const Appearance = {
            getColorScheme: () => "light",
            addChangeListener: () => ({ remove() {} }),
          };
          export const Platform = { OS: "macos", select: (spec) => spec.native ?? spec.default };
          export const StyleSheet = {
            create: (styles) => styles,
            flatten: (style) =>
              Array.isArray(style)
                ? Object.assign({}, ...style.flat(Infinity).filter(Boolean))
                : (style ?? undefined),
          };
          export const View = React.forwardRef(function View(props, ref) {
            React.useImperativeHandle(ref, () => ({
              getBoundingClientRect: () => ({ top: props.testID === "anchor" ? 0 : 12, height: 40 }),
            }));
            return React.createElement("View", props, props.children);
          });
          export function Text(props) {
            return React.createElement("Text", props, props.children);
          }
        `,
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "gpui-rich-prompt" }, () => ({
        loader: "js",
        resolveDir: APP_DIR,
        contents: `
          import React from "react";
          export const captured = {};
          export function encodePromptTokens(tokens) {
            return JSON.stringify(tokens);
          }
          export function PromptTextView(props) {
            if (props.testID) captured[props.testID] = props;
            return React.createElement("PaseoPromptTextView", props);
          }
        `,
      }));
    },
  };
}

async function runBundleProbe<T>(contents: string): Promise<T> {
  const result = await build({
    stdin: {
      resolveDir: APP_DIR,
      loader: "tsx",
      contents,
    },
    bundle: true,
    format: "cjs",
    platform: "node",
    write: false,
    jsx: "automatic",
    alias: {
      "@": path.join(APP_DIR, "src"),
      react: REACT_PATH,
      "react/jsx-runtime": REACT_JSX_RUNTIME_PATH,
    },
    plugins: [createGpuiProbePlugin()],
  });

  const run = spawnSync(process.execPath, [], {
    cwd: APP_DIR,
    encoding: "utf8",
    input: result.outputFiles[0]!.text,
  });
  if (run.status !== 0) {
    throw new Error(
      `Probe failed (${run.status}, ${run.error?.message ?? "no error"}):\n${run.stderr}\n${run.stdout}`,
    );
  }
  return JSON.parse(run.stdout.trim()) as T;
}

async function runPromptTextThemeProbe(): Promise<ProbeOutput> {
  return runBundleProbe<ProbeOutput>(`
        import React from "react";
        import { create, act } from "react-test-renderer";
        import { StyleSheet, UnistylesProvider, UnistylesRuntime } from "react-native-unistyles";
        import { darkTheme, lightTheme } from ${JSON.stringify(THEME_FILE)};
        import { PromptText } from ${JSON.stringify(PROMPT_TEXT_GPUI)};
        import { captured } from "../../../../paseo-rich-prompt/src";

        globalThis.IS_REACT_ACT_ENVIRONMENT = true;

        StyleSheet.configure({
          themes: { light: lightTheme, dark: darkTheme },
          breakpoints: { xs: 0, md: 768 },
          settings: { initialTheme: "light", adaptiveThemes: false },
        });

        const styles = StyleSheet.create((theme) => ({
          text: {
            color: theme.colors.foreground,
            fontSize: theme.fontSize.content,
          },
        }));

        let parentRenders = 0;
        const StaticParent = React.memo(function StaticParent() {
          parentRenders += 1;
          return (
            <>
              <PromptText testID="single" source="hello" style={styles.text} />
              <PromptText
                testID="array"
                source="world"
                style={[styles.text, { marginTop: 6 }]}
              />
            </>
          );
        });

        function pick(props) {
          return {
            textColor: props.textColor,
            fontSize: props.fontSize,
            lineHeight: props.lineHeight,
            fontFamily: props.fontFamily,
            filePillBackgroundColor: props.filePillBackgroundColor,
            accentPillTextColor: props.accentPillTextColor,
            style: props.style,
          };
        }

        let renderer;
        act(() => {
          renderer = create(
            <UnistylesProvider>
              <StaticParent />
            </UnistylesProvider>,
          );
        });
        const initialSingle = pick(captured.single);
        const initialArray = pick(captured.array);

        act(() => {
          UnistylesRuntime.setTheme("dark");
        });
        const afterDarkSingle = pick(captured.single);
        const afterDarkArray = pick(captured.array);

        act(() => {
          UnistylesRuntime.updateTheme("dark", (t) => ({
            ...t,
            fontFamily: { ...t.fontFamily, ui: "TestSans" },
            fontSize: { ...t.fontSize, content: 19 },
          }));
        });
        const afterFontUpdateSingle = pick(captured.single);

        act(() => {
          renderer.unmount();
        });

        console.log(JSON.stringify({
          parentRenders,
          initialSingle,
          afterDarkSingle,
          afterFontUpdateSingle,
          initialArray,
          afterDarkArray,
        }));
      `);
}

async function runChatFindPromptTextProbe(): Promise<ChatFindProbeOutput> {
  return runBundleProbe<ChatFindProbeOutput>(`
    import React from "react";
    import { create, act } from "react-test-renderer";
    import { StyleSheet, UnistylesProvider, UnistylesRuntime } from "react-native-unistyles";
    import { darkTheme, lightTheme } from ${JSON.stringify(THEME_FILE)};
    import { ChatFindSelectionProvider } from ${JSON.stringify(CHAT_FIND_SELECTION)};
    import { PromptText } from ${JSON.stringify(PROMPT_TEXT_GPUI)};
    import { createPromptLanguage } from "./src/rich-text/internal/grammar";

    globalThis.IS_REACT_ACT_ENVIRONMENT = true;

    StyleSheet.configure({
      themes: { light: lightTheme, dark: darkTheme },
      breakpoints: { xs: 0, md: 768 },
      settings: { initialTheme: "light", adaptiveThemes: false },
    });

    const {
      ChatFindRow,
      ChatFindSurfaces,
      FindableText,
      MessageFindSurfaces,
    } = require(${JSON.stringify(CHAT_FIND_SURFACE_GPUI)});

    const styles = StyleSheet.create((theme) => ({
      text: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize.content,
      },
    }));

    const source = 'Inspect @"src/app.ts"\\nand app config';
    const prompt = createPromptLanguage({ atStart: [], inline: [] });
    const surfaces = new MessageFindSurfaces();

    function renderTree(selectedItemId) {
      return (
        <UnistylesProvider>
          <ChatFindSurfaces.Provider value={surfaces}>
            <ChatFindSelectionProvider value={selectedItemId}>
              <ChatFindRow rowId="row-1" messageId="msg-1">
                <FindableText text={source} style={styles.text}>
                  <PromptText testID="user-prompt" source={source} prompt={prompt} style={styles.text} />
                </FindableText>
              </ChatFindRow>
            </ChatFindSelectionProvider>
          </ChatFindSurfaces.Provider>
        </UnistylesProvider>
      );
    }

    let renderer;
    act(() => {
      renderer = create(renderTree(null));
    });
    const initialViews = renderer.root.findAllByType("PaseoPromptTextView");
    const initialHasPromptView = initialViews.length === 1;
    const initialTokensCount = JSON.parse(initialViews[0].props.tokensJson).length;

    // Select msg-1 in Chat Find and count matches for "app".
    act(() => {
      surfaces.show("msg-1", "app", null);
      renderer.update(renderTree("msg-1"));
    });
    const searchingHasPromptView =
      renderer.root.findAllByType("PaseoPromptTextView").length === 1;
    const countWhileSearching = surfaces.count("msg-1");

    // Highlight second occurrence (on line 2) and deliver onTextLayout geometry.
    act(() => {
      surfaces.show("msg-1", "app", 1);
    });
    const searchedText = renderer.root.findAllByType("Text").find((n) => typeof n.props.onTextLayout === "function");
    act(() => {
      searchedText.props.onTextLayout({
        nativeEvent: {
          lines: [
            { text: 'Inspect @"src/app.ts"', y: 0, height: 20 },
            { text: "and app config", y: 22, height: 20 },
          ],
        },
      });
    });
    const innerTexts = searchedText.findAllByType("Text").filter((n) => n !== searchedText);
    const activeHighlightedText = innerTexts[0]?.props.children ?? null;
    const activeRegion = surfaces.active()?.region ?? null;

    // Switch theme while SearchedText is mounted, then close find and verify PromptText restores cleanly.
    act(() => {
      UnistylesRuntime.setTheme("dark");
      surfaces.clear();
      renderer.update(renderTree(null));
    });
    const restoredViews = renderer.root.findAllByType("PaseoPromptTextView");
    const restoredHasPromptView = restoredViews.length === 1;
    const restoredTokensCount = JSON.parse(restoredViews[0].props.tokensJson).length;
    const restoredTextColor = restoredViews[0].props.textColor;

    act(() => {
      renderer.unmount();
    });

    console.log(JSON.stringify({
      initialHasPromptView,
      initialTokensCount,
      searchingHasPromptView,
      countWhileSearching,
      activeHighlightedText,
      activeRegion,
      restoredHasPromptView,
      restoredTokensCount,
      restoredTextColor,
    }));
  `);
}

describe("PromptText GPUI Unistyles live updates", () => {
  it("updates textColor, typography, and pill colors on live Light -> Dark and Appearance changes even when the parent does not re-render", async () => {
    const out = await runPromptTextThemeProbe();

    // Parent mimics a memoized/unchanged chat bubble holding the initial Light style object.
    expect(out.parentRenders).toBe(1);

    expect(out.initialSingle.textColor).toBe(lightTheme.colors.foreground);
    expect(out.initialSingle.fontSize).toBe(lightTheme.fontSize.content);
    expect(out.initialSingle.filePillBackgroundColor).toBe(lightTheme.colors.interactionHighlight);
    expect(out.initialSingle.accentPillTextColor).toBe(lightTheme.colors.promptAccent);

    expect(out.afterDarkSingle.textColor).toBe(darkTheme.colors.foreground);
    expect(out.afterDarkSingle.fontSize).toBe(darkTheme.fontSize.content);
    expect(out.afterDarkSingle.filePillBackgroundColor).toBe(darkTheme.colors.interactionHighlight);
    expect(out.afterDarkSingle.accentPillTextColor).toBe(darkTheme.colors.promptAccent);

    expect(out.afterFontUpdateSingle.textColor).toBe(darkTheme.colors.foreground);
    expect(out.afterFontUpdateSingle.fontSize).toBe(19);
    expect(out.afterFontUpdateSingle.lineHeight).toBe(Math.round(19 * 1.4));
    expect(out.afterFontUpdateSingle.fontFamily).toBe("TestSans");

    expect(out.initialArray.textColor).toBe(lightTheme.colors.foreground);
    expect(out.afterDarkArray.textColor).toBe(darkTheme.colors.foreground);
    expect(out.afterDarkArray.style).toEqual({ marginTop: 6 });
  });

  it("keeps Chat Find counting, highlighting, activeRect reveal, and PromptText restore intact on GPUI", async () => {
    const out = await runChatFindPromptTextProbe();

    expect(out.initialHasPromptView).toBe(true);
    expect(out.initialTokensCount).toBe(1);

    expect(out.searchingHasPromptView).toBe(false);
    expect(out.countWhileSearching).toBe(2);
    expect(out.activeHighlightedText).toBe("app");
    expect(out.activeRegion).toEqual({ rowId: "row-1", top: 22, height: 20 });

    expect(out.restoredHasPromptView).toBe(true);
    expect(out.restoredTokensCount).toBe(1);
    expect(out.restoredTextColor).toBe(darkTheme.colors.foreground);
  });
});
