import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const requireConfig = createRequire(import.meta.url);
const CONFIG_PATH = path.resolve(import.meta.dirname, "../metro.config.cjs");

interface MetroConfig {
  resolver: {
    resolveRequest(context: object, moduleName: string, platform: string): { filePath: string };
  };
}

function loadMetroConfig(env: Record<string, string>): MetroConfig {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  delete requireConfig.cache[CONFIG_PATH];
  return requireConfig(CONFIG_PATH) as MetroConfig;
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
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["a watchdog build", { PASEO_WATCHDOG_BUILD: "1" }, "profiling"],
    [
      "a watchdog build that opts out",
      { PASEO_WATCHDOG_BUILD: "1", PASEO_REACT_PROFILING: "0" },
      "prod",
    ],
    ["an ordinary build", { PASEO_WATCHDOG_BUILD: "0" }, "prod"],
  ])(
    "ships the right Android renderer in %s",
    (_build, env, variant) => {
      const config = loadMetroConfig(env);
      expect(resolvedModule(config, "../implementations/ReactFabric-prod", "android")).toBe(
        `../implementations/ReactFabric-${variant}`,
      );
    },
    60_000,
  );

  it.each([
    ["by default", {}, "react-dom/profiling"],
    ["when opted out", { PASEO_REACT_PROFILING: "0" }, "react-dom/client"],
  ])(
    "resolves the web profiling renderer %s",
    (_case, env, expected) => {
      const config = loadMetroConfig({ PASEO_WEB_PROFILING: "1", ...env });
      expect(resolvedModule(config, "react-dom/client", "web")).toBe(expected);
    },
    60_000,
  );
});
