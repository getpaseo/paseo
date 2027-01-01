import { spawnSync } from "node:child_process";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const APP_DIR = path.resolve(import.meta.dirname, "../../..");
const GPUI_DIR = path.join(APP_DIR, "gpui");
const ADAPTER_UNISTYLES = path.join(GPUI_DIR, "adapters/unistyles.js");
const EXTERNAL_LINK = path.join(import.meta.dirname, "external-link.tsx");
const THEME_FILE = path.join(APP_DIR, "src/styles/theme.ts");

async function renderExternalLinkThroughGpuiUnistyles() {
  const hostStubPlugin = {
    name: "gpui-host-stub",
    setup(pluginBuild: {
      onResolve: (
        opts: { filter: RegExp },
        cb: (args: { path: string }) => { path: string; namespace?: string } | null,
      ) => void;
      onLoad: (
        opts: { filter: RegExp; namespace: string },
        cb: (args: { path: string }) => { contents: string; loader: "js" },
      ) => void;
    }) {
      pluginBuild.onResolve({ filter: /^react-native-unistyles$/ }, () => ({
        path: ADAPTER_UNISTYLES,
      }));
      pluginBuild.onResolve({ filter: /^react-native$/ }, () => ({
        path: "gpui-rn",
        namespace: "gpui-rn",
      }));
      pluginBuild.onResolve({ filter: /^@\/components\/ui\/tooltip$/ }, () => ({
        path: "tooltip-stub",
        namespace: "tooltip-stub",
      }));
      pluginBuild.onResolve({ filter: /^@\/utils\/open-external-url$/ }, () => ({
        path: "open-url-stub",
        namespace: "open-url-stub",
      }));
      pluginBuild.onResolve({ filter: /^lucide-react-native\/icons\// }, () => ({
        path: "lucide-icon",
        namespace: "lucide-icon",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "tooltip-stub" }, () => ({
        loader: "js",
        contents: `export const Tooltip = ({ children }) => children; export const TooltipContent = ({ children }) => children; export const TooltipTrigger = ({ children }) => children;`,
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "open-url-stub" }, () => ({
        loader: "js",
        contents: `export async function openExternalUrl() {}`,
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "lucide-icon" }, () => ({
        loader: "js",
        contents: `export default function Icon() { return null; }`,
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "gpui-rn" }, () => ({
        loader: "js",
        contents: `
          import React from "react";
          export const captured = { pressables: [] };
          export const Dimensions = {
            get: () => ({ width: 1280, height: 800 }),
            addEventListener: () => ({ remove() {} }),
          };
          export const PixelRatio = {
            get: () => 2,
            getFontScale: () => 1,
          };
          export const Appearance = {
            getColorScheme: () => "light",
            addChangeListener: () => ({ remove() {} }),
          };
          // GPUI Pressable sets no default cursor; only style.cursor reaches CursorStyle.
          export function Pressable({ children, ...props }) {
            captured.pressables.push(props);
            const body = typeof children === "function" ? children({ hovered: false, pressed: false }) : children;
            return React.createElement("gpui-pressable", null, body);
          }
          export function View({ children }) {
            return React.createElement("gpui-view", null, children);
          }
          export function Text({ children }) {
            return React.createElement("gpui-text", null, children);
          }
          export const Platform = { OS: "macos", select: (spec) => spec.native ?? spec.default };
          export const StyleSheet = {
            create: (styles) => styles,
            flatten: (style) =>
              Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {}),
            absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
          };
        `,
      }));
    },
  };

  const result = await build({
    stdin: {
      resolveDir: APP_DIR,
      loader: "tsx",
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { captured, StyleSheet as RNStyleSheet } from "react-native";
        import { StyleSheet, resolveStyle } from "react-native-unistyles";
        import { lightTheme } from ${JSON.stringify(THEME_FILE)};
        StyleSheet.configure({
          themes: { light: lightTheme },
          settings: { initialTheme: "light" },
        });
        const { ExternalLink } = await import(${JSON.stringify(EXTERNAL_LINK)});
        renderToStaticMarkup(
          React.createElement(ExternalLink, { href: "https://paseo.sh/docs", label: "Docs" }),
        );
        const link = captured.pressables.find((props) => props.accessibilityRole === "link");
        console.log(
          JSON.stringify({
            role: link?.accessibilityRole ?? null,
            hitSlop: link?.hitSlop ?? null,
            style: link ? RNStyleSheet.flatten(resolveStyle(link.style)) : null,
          }),
        );
      `,
    },
    bundle: true,
    format: "esm",
    platform: "node",
    alias: { "@": path.join(APP_DIR, "src") },
    write: false,
    plugins: [hostStubPlugin],
    external: ["react", "react-dom/server"],
    logLevel: "silent",
  });

  const code = result.outputFiles[0]?.text;
  if (!code) throw new Error("esbuild produced no output");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: APP_DIR,
    encoding: "utf8",
  });
  if (run.status !== 0) {
    throw new Error(run.stderr || run.stdout || `node exited with ${run.status}`);
  }
  return JSON.parse(run.stdout.trim()) as {
    role: string | null;
    hitSlop: number | null;
    style: Record<string, unknown> | null;
  };
}

describe("ExternalLink (GPUI Unistyles)", () => {
  it("resolves cursor pointer onto the Pressable that owns hitSlop", async () => {
    const rendered = await renderExternalLinkThroughGpuiUnistyles();

    expect(rendered.role).toBe("link");
    expect(rendered.hitSlop).toBe(8);
    expect(rendered.style).toMatchObject({ cursor: "pointer" });
  });
});
