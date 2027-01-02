import { defineConfig, configDefaults } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import path from "path";
import fs from "fs";
import { transformSync } from "@babel/core";
import { build } from "esbuild";

// Set this before Vite resolves dependencies and Vitest starts its workers.
Object.assign(process.env, { NODE_ENV: "test" });

const appNodeModules = path.resolve(__dirname, "node_modules");
const rootNodeModules = path.resolve(__dirname, "../../node_modules");
const resolvePackageEntry = (packageName: string) => {
  const appPackagePath = path.resolve(appNodeModules, packageName);
  return fs.existsSync(appPackagePath)
    ? appPackagePath
    : path.resolve(rootNodeModules, packageName);
};

const LUCIDE_CATALOG_ID = "\0lucide-catalog";
const LUCIDE_ICON_ID_PREFIX = "\0lucide-icon:";
// Draws a span named after the icon file, `arrow-down-0-1` as `ArrowDown01`.
const LUCIDE_STUB_SOURCE = `import { createElement } from "react";
function lucideIconStub(file) {
  const name = file.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join("");
  return function LucideIconStub({ color, size }) {
    return createElement("span", { "data-icon": name, color, size });
  };
}`;

export default defineConfig({
  ...(process.env.PASEO_VITEST_CACHE_DIR ? { cacheDir: process.env.PASEO_VITEST_CACHE_DIR } : {}),
  plugins: [
    {
      name: "lucide-icon-stubs",
      enforce: "pre",
      // The real icons draw through react-native-svg. A test draws a span that names its icon, so
      // it can assert which icon a surface chose. The catalog exports the real barrel's names over
      // those spans, so name lookups see every Lucide icon.
      resolveId(source) {
        if (source === "lucide-react-native") return LUCIDE_CATALOG_ID;
        const icon = /^lucide-react-native\/icons\/([\w-]+)$/.exec(source);
        if (!icon) return;
        // A misspelled icon file fails here as it does in Metro.
        const file = path.resolve(
          resolvePackageEntry("lucide-react-native"),
          `dist/esm/icons/${icon[1]}.mjs`,
        );
        if (!fs.existsSync(file)) throw new Error(`lucide-react-native has no icon "${icon[1]}"`);
        return `${LUCIDE_ICON_ID_PREFIX}${icon[1]}`;
      },
      load(id) {
        if (id.startsWith(LUCIDE_ICON_ID_PREFIX)) {
          const file = id.slice(LUCIDE_ICON_ID_PREFIX.length);
          return `${LUCIDE_STUB_SOURCE}\nexport default lucideIconStub(${JSON.stringify(file)});`;
        }
        if (id !== LUCIDE_CATALOG_ID) return;
        const barrel = fs.readFileSync(
          path.resolve(
            resolvePackageEntry("lucide-react-native"),
            "dist/esm/lucide-react-native.mjs",
          ),
          "utf8",
        );
        const exports = [
          ...barrel.matchAll(/^export \{([^}]*)\} from '\.\/icons\/([\w-]+)\.mjs';$/gm),
        ];
        return [
          LUCIDE_STUB_SOURCE,
          ...exports.map(
            ([, names, file], index) =>
              `const icon${index} = lucideIconStub(${JSON.stringify(file)});\nexport { ${[
                ...names.matchAll(/default as (\w+)/g),
              ]
                .map(([, name]) => `icon${index} as ${name}`)
                .join(", ")} };`,
          ),
        ].join("\n");
      },
      transform(source, id) {
        if (
          path.resolve(id.split("?")[0]) !==
          path.resolve(__dirname, "src/plugins/lucide-catalog/catalog.ts")
        ) {
          return;
        }
        // Metro resolves literal requires lazily; Vite leaves them to Node CJS, which would hit
        // react-native's Flow entrypoint. Substitute the same per-icon stub and validate paths.
        const lucideRoot = resolvePackageEntry("lucide-react-native");
        const rewritten = source.replace(
          /require\("lucide-react-native\/icons\/([\w-]+)"\)/g,
          (_, name: string) => {
            const file = path.resolve(lucideRoot, `dist/esm/icons/${name}.mjs`);
            if (!fs.existsSync(file)) throw new Error(`lucide-react-native has no icon "${name}"`);
            return `lucideIconStub(${JSON.stringify(name)})`;
          },
        );
        return { code: `${LUCIDE_STUB_SOURCE}\n${rewritten}`, map: null };
      },
    },
    {
      name: "bundle-expo-runtime",
      // Expo initializes import.meta through a literal require of TypeScript.
      // Bundle that boundary so Node need not resolve Metro's extensionless require.
      async transform(_source, id) {
        if (!id.endsWith("/expo/src/winter/runtime.ts")) return;
        const result = await build({
          entryPoints: [id],
          bundle: true,
          format: "esm",
          platform: "neutral",
          define: { __DEV__: "false" },
          write: false,
        });
        return { code: result.outputFiles[0].text, map: null };
      },
    },
    {
      name: "markdown-wasm-commonjs-export",
      transform(source, id) {
        // The ESM package contains a CommonJS WASM factory. Metro handles the
        // interop; Vite needs an ESM export instead of the CommonJS trailer.
        // Vite can request the file with a version query (`md4c.js?v=<hash>`), so match the
        // path without it.
        if (!id.split("?")[0].endsWith("/lib/module/web/wasm/md4c.js")) return;
        const trailer = source.lastIndexOf("\nif (typeof exports === 'object'");
        if (trailer < 0) throw new Error("Markdown WASM CommonJS trailer was not found");
        return {
          code: `${source.slice(0, trailer)}\nexport default createMd4cModule;`,
          map: null,
        };
      },
    },
    {
      name: "reanimated-web-style-helpers",
      transform(_source, id) {
        // Reanimated writes animated styles to the DOM through react-native-web helpers it loads
        // with `require` inside try/catch. Vite serves ESM, so the require throws, the helpers stay
        // undefined, and the first animated style update after mount crashes the component.
        if (
          !id.split("?")[0].endsWith("/lib/module/ReanimatedModule/js-reanimated/webUtils.web.js")
        ) {
          return;
        }
        return {
          code: [
            'export { default as createReactDOMStyle } from "react-native-web/dist/exports/StyleSheet/compiler/createReactDOMStyle";',
            'export { createTransformValue, createTextShadowValue } from "react-native-web/dist/exports/StyleSheet/preprocess";',
          ].join("\n"),
          map: null,
        };
      },
    },
    {
      name: "compile-react-components",
      enforce: "pre",
      transform(source, id) {
        // Exercise compiler-sensitive labels, overlay lifetime, timeline row revisions and themed
        // sidebar styles in the same form as Expo.
        const usageComponent = id.includes("/src/usage/") && id.endsWith(".tsx");
        const overlayLayer = id.endsWith("/src/lib/overlay-root.ts");
        const streamRow = id.endsWith("/src/agent-stream/stream-row.tsx");
        const sidebarSurface = id.endsWith("/src/components/sidebar-surface.tsx");
        const compiled = usageComponent || overlayLayer || streamRow || sidebarSurface;
        if (!compiled || id.includes(".test.")) return;
        const result = transformSync(source, {
          filename: id,
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ["typescript", "jsx"] },
          plugins: [["babel-plugin-react-compiler", { target: "19" }]],
          sourceMaps: true,
        });
        if (result?.code) return { code: result.code, map: result.map };
      },
    },
    {
      name: "bundle-i18n-resources",
      // Metro resolves literal requires lazily. Vite's TS transform leaves them
      // to Node, which cannot resolve the resource modules. Bundle this boundary
      // so unit and browser consumers exercise the same deferred module loading.
      async transform(_source, id) {
        if (path.resolve(id) !== path.resolve(__dirname, "src/i18n/i18next.ts")) return;
        const result = await build({
          entryPoints: [id],
          bundle: true,
          format: "esm",
          platform: "neutral",
          external: ["i18next", "react-i18next"],
          write: false,
        });
        return { code: result.outputFiles[0].text, map: null };
      },
    },
  ],
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, "e2e/**"],
    projects: [
      {
        extends: true,
        resolve: {
          // Unit stores use the production native mutex; real browser tests use Web Locks.
          alias: [
            {
              find: "@/composer/draft/creation-admission-lock",
              replacement: path.resolve(__dirname, "src/composer/draft/creation-admission-lock.ts"),
            },
          ],
        },
        test: {
          name: "unit",
          environment: "node",
          include: [
            "src/**/*.{test,spec}.{ts,tsx}",
            "modules/**/*.{test,spec}.{ts,tsx}",
            "bundler/**/*.{test,spec}.{ts,tsx}",
            "plugins/**/*.{test,spec}.{ts,tsx}",
            "native-release-version.test.ts",
            "app.config.test.ts",
            "vitest-environment.test.ts",
            "android-markdown-keep-rules.test.ts",
            "gpui/adapters/lucide-create-icon.test.ts",
            "gpui/adapters/sqlite.test.ts",
          ],
          setupFiles: [path.resolve(__dirname, "vitest.setup.ts")],
          exclude: [...configDefaults.exclude, "e2e/**", "src/**/*.browser.{test,spec}.{ts,tsx}"],
        },
      },
      {
        extends: true,
        resolve: {
          alias: [
            // The app renders LegendList on native only, from the patched native build. Browser
            // tests render that build too, instead of the package's separate web build. Unit tests
            // load it outside Vite, where its react-native import would miss the web alias.
            {
              find: /^@legendapp\/list\/react-native$/,
              replacement: path.resolve(rootNodeModules, "@legendapp/list/react-native.mjs"),
            },
          ],
        },
        test: {
          name: "browser",
          fileParallelism: false,
          include: ["src/**/*.browser.{test,spec}.{ts,tsx}"],
          setupFiles: [path.resolve(__dirname, "vitest.browser.setup.ts")],
          browser: {
            enabled: true,
            provider: playwright({
              launchOptions: {
                args: [
                  // Exercise real WebGL glyph rendering on GPU-less CI runners.
                  "--enable-unsafe-swiftshader",
                ],
              },
            }),
            headless: true,
            viewport: { width: 1280, height: 800 },
            connectTimeout: 180_000,
            instances: [{ browser: "chromium" }],
            screenshotDirectory: ".vitest-screenshots",
          },
          globalSetup: path.resolve(__dirname, "src/runtime/websocket-test-global-setup.ts"),
        },
      },
    ],
    /**
     * Expo pulls in native tooling (xcode, etc.) that executes files relying on `process.send`.
     * Vitest's default worker pool uses worker_threads, which intentionally stub that API and
     * immediately throw `Unexpected call to process.send`. Running the suite in forked processes
     * keeps `process.send` intact so the app tests can boot before hitting the intentional failures.
     */
    pool: "forks",
    // On 4-CPU CI runners, capping unit tests at 2 workers leaves half the machine idle.
    // Browser shards set fileParallelism: false and manage their own concurrency in run-tests.mjs.
    maxWorkers: process.env.CI ? "100%" : 2,
    server: {
      deps: {
        fallbackCJS: true,
        inline: [
          "react-native-enriched-markdown",
          "zustand",
          "@tanstack/react-query",
          "react-native-web",
          "react-native-reanimated",
          "react-native-worklets",
          "react-native-gesture-handler",
          "react-native-keyboard-controller",
        ],
      },
    },
  },
  // Reanimated and gesture-handler pick platform files by extension
  // (e.g. `GestureHandlerRootView.web.js`). Vite's optimizer does not apply `resolve.extensions`,
  // so it scans the native files and dies on imports react-native-web has no answer for.
  // Unbundled, the same imports go through the resolver below and land on the web files.
  optimizeDeps: {
    // Expo's public navigation barrel also loads screens. Match Metro's web-first resolution
    // while optimizing its CJS dependencies, including DebugContainer.web.js.
    esbuildOptions: {
      resolveExtensions: [
        ".web.js",
        ".web.jsx",
        ".web.ts",
        ".web.tsx",
        ".js",
        ".jsx",
        ".ts",
        ".tsx",
        ".json",
      ],
    },
    // Bundle the CJS dependencies of the excluded gesture-handler package for the browser.
    include: [
      "react/jsx-runtime",
      "react/compiler-runtime",
      "expo-router/react-navigation",
      "@testing-library/react",
      "@tanstack/react-query",
      "@tanstack/react-virtual",
      "@legendapp/list/react-native",
      "react-i18next",
      "i18next",
      "@marijn/find-cluster-break",
      "tiny-invariant",
      "react/jsx-dev-runtime",
      "react-native-gesture-handler > hoist-non-react-statics",
      "react-native-gesture-handler > invariant",
      // Loaded by the reanimated-web-style-helpers plugin, which the dependency scan does not see.
      "react-native-web/dist/exports/StyleSheet/compiler/createReactDOMStyle",
      "react-native-web/dist/exports/StyleSheet/preprocess",
      // Dynamically imported by the excluded react-native-enriched-markdown package;
      // pre-optimizing avoids mid-suite Vite re-optimization invalidating browser imports.
      "katex",
      // Dynamically imported by the Fabric list-ready browser test to mirror React Native's
      // nativeRuntimeScheduler priority ordering ahead of passive effects.
      "scheduler",
    ],
    exclude: [
      // Native only, and faked by the one test that loads the native text input. Bundling it fails
      // on its imports of React Native internals.
      "@mattermost/react-native-paste-input",
      // GPUI-only package installed under packages/app/gpui, not app node_modules.
      "@react-native-gpui/core/desktop",
      "react-native-enriched-markdown",
      "react-native-reanimated",
      "react-native-gesture-handler",
      "react-native-keyboard-controller",
    ],
  },
  // babel-preset-expo compiles JSX with the automatic runtime, so app modules don't import React.
  esbuild: { jsx: "automatic" },
  // The globals a React Native bundler defines, which esbuild is no longer there to supply for
  // the package excluded above.
  define: {
    "process.env.JEST_WORKER_ID": "undefined",
    __DEV__: "false",
    global: "globalThis",
  },
  resolve: {
    extensions: [
      ".web.mjs",
      ".web.js",
      ".web.mts",
      ".web.ts",
      ".web.jsx",
      ".web.tsx",
      ".mjs",
      ".js",
      ".mts",
      ".ts",
      ".jsx",
      ".tsx",
      ".json",
    ],
    alias: [
      {
        find: /^@getpaseo\/relay\/e2ee$/,
        replacement: path.resolve(__dirname, "../relay/src/e2ee.ts"),
      },
      {
        find: /^@getpaseo\/relay$/,
        replacement: path.resolve(__dirname, "../relay/src/index.ts"),
      },
      { find: "@", replacement: path.resolve(__dirname, "src") },
      // Keep keyboard-controller's imports in Vite so native aliases and platform extensions apply.
      {
        find: /^react-native-keyboard-controller$/,
        replacement: path.resolve(
          resolvePackageEntry("react-native-keyboard-controller"),
          "lib/module/index.js",
        ),
      },
      // The CJS entry bypasses Vite's React Native alias and web-extension resolution.
      {
        find: /^react-native-gesture-handler$/,
        replacement: path.resolve(
          rootNodeModules,
          "react-native-gesture-handler/lib/module/index.js",
        ),
      },
      // Must precede the `react-native` alias: a string `find` matches by prefix, so this subpath
      // would otherwise resolve inside a react-native-web *file* and break the dependency scan.
      // Reanimated only imports it on the native path, which no test takes.
      {
        find: /^react-native\/Libraries\/Renderer\/shims\/ReactFabric$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-fabric-shim.ts"),
      },
      // The CJS entry requires the real react-native, whose Flow sources do not parse.
      {
        find: /^@floating-ui\/react-native$/,
        replacement: path.resolve(
          rootNodeModules,
          "@floating-ui/react-native/dist/floating-ui.react-native.esm.js",
        ),
      },
      // Point to react-native-web's ESM build so Vite can transform its imports and apply the
      // react alias below (the CJS build uses require('react') which bypasses
      // Vite alias resolution). The stub re-exports it and adds what web lacks.
      {
        find: "react-native",
        replacement: path.resolve(__dirname, "test-stubs/react-native.mjs"),
      },
      { find: "react", replacement: resolvePackageEntry("react") },
      {
        find: "react-dom",
        replacement: resolvePackageEntry("react-dom"),
      },
      {
        find: /^@xterm\/addon-ligatures\/lib\/addon-ligatures\.mjs$/,
        replacement: path.resolve(__dirname, "test-stubs/xterm-addon-ligatures.ts"),
      },
      {
        find: /^@xterm\/addon-ligatures$/,
        replacement: path.resolve(__dirname, "test-stubs/xterm-addon-ligatures.ts"),
      },
      {
        find: /^react-native-unistyles$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-unistyles.ts"),
      },
      {
        find: /^react-native-svg$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-svg.ts"),
      },
      // Both ship untranspiled Flow and fail to parse on import, which takes out any test that
      // mounts a menu surface.
      {
        find: /^react-native-safe-area-context$/,
        replacement: path.resolve(__dirname, "test-stubs/react-native-safe-area-context.ts"),
      },
      {
        find: /^@gorhom\/bottom-sheet$/,
        replacement: path.resolve(__dirname, "test-stubs/gorhom-bottom-sheet.ts"),
      },
      {
        find: /^react-native-reanimated\/scripts\/validate-worklets-version$/,
        replacement: path.resolve(__dirname, "test-stubs/reanimated-validate-worklets-version.ts"),
      },
      {
        find: /^expo-clipboard$/,
        replacement: path.resolve(__dirname, "test-stubs/expo-clipboard.ts"),
      },
      {
        find: /^expo-linking$/,
        replacement: path.resolve(__dirname, "test-stubs/expo-linking.ts"),
      },
      // No Node implementation: every call on the real module rejects, so a test
      // touching a persisted store drowns in unhandled rejections.
      {
        find: /^@react-native-async-storage\/async-storage$/,
        replacement: path.resolve(__dirname, "test-stubs/async-storage.ts"),
      },
    ],
  },
});
