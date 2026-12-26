import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requireConfig = createRequire(import.meta.url);
const METRO_CONFIG_PATH = path.resolve(import.meta.dirname, "../metro.config.cjs");
const APP_CONFIG_PATH = path.resolve(import.meta.dirname, "../app.config.js");

interface MetroConfig {
  resolver: {
    resolveRequest(context: object, moduleName: string, platform: string): { filePath: string };
  };
}

function stubBuildFlags(flags: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(flags)) vi.stubEnv(name, value);
}

function loadMetroConfig(): MetroConfig {
  delete requireConfig.cache[METRO_CONFIG_PATH];
  return requireConfig(METRO_CONFIG_PATH) as MetroConfig;
}

// Metro's default resolver hands over to the context's, so this reports the module it was asked for.
function resolvedModule(config: MetroConfig, moduleName: string, platform: string): string {
  const context = {
    originModulePath: "/react-native/Libraries/Renderer/shims/ReactFabric.js",
    resolveRequest: (_context: object, name: string) => ({ type: "sourceFile", filePath: name }),
  };
  return config.resolver.resolveRequest(context, moduleName, platform).filePath;
}

describe("React profiling renderer selection", () => {
  // A shell set up for a diagnostic build must not change what "by default" means here.
  beforeEach(() => {
    for (const name of ["PASEO_WATCHDOG_BUILD", "PASEO_REACT_PROFILING", "PASEO_WEB_PROFILING"]) {
      vi.stubEnv(name, undefined);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { build: "an ordinary build", flags: {}, profiling: false },
    { build: "a watchdog build", flags: { PASEO_WATCHDOG_BUILD: "1" }, profiling: true },
    {
      build: "a watchdog build that opts out",
      flags: { PASEO_WATCHDOG_BUILD: "1", PASEO_REACT_PROFILING: "0" },
      profiling: false,
    },
  ])(
    "ships and reports the same Android renderer in $build",
    ({ flags, profiling }) => {
      stubBuildFlags(flags);

      expect(
        resolvedModule(loadMetroConfig(), "../implementations/ReactFabric-prod", "android"),
      ).toBe(`../implementations/ReactFabric-${profiling ? "profiling" : "prod"}`);
      expect(requireConfig(APP_CONFIG_PATH)().extra.androidReactProfiling).toBe(profiling);
    },
    60_000,
  );

  it.each([
    ["by default", {}, "react-dom/profiling"],
    ["when opted out", { PASEO_REACT_PROFILING: "0" }, "react-dom/client"],
  ])(
    "resolves the web profiling renderer %s",
    (_case, flags, expected) => {
      stubBuildFlags({ PASEO_WEB_PROFILING: "1", ...flags });
      expect(resolvedModule(loadMetroConfig(), "react-dom/client", "web")).toBe(expected);
    },
    60_000,
  );
});
