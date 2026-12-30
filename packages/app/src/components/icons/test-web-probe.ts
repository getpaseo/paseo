import { spawnSync } from "node:child_process";
import path from "node:path";
import { build } from "esbuild";

const APP_DIR = path.resolve(import.meta.dirname, "../../..");
const SRC_DIR = path.resolve(import.meta.dirname, "../..");

/**
 * Bundles a small web probe with real `react-native-web`, `react-native-svg`, and
 * `lucide-react-native` (bypassing Vitest's test stubs) and executes it in Node so icon tests can
 * assert against actual rendered SVG markup.
 */
export async function renderWebProbe(contents: string) {
  const { outputFiles } = await build({
    stdin: {
      contents,
      resolveDir: APP_DIR,
      loader: "jsx",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    mainFields: ["browser", "module", "main"],
    conditions: ["browser"],
    resolveExtensions: [".web.tsx", ".web.ts", ".web.js", ".tsx", ".ts", ".js", ".json"],
    alias: { "react-native": "react-native-web", "@": SRC_DIR },
    jsx: "automatic",
    define: { __DEV__: "true", "process.env.NODE_ENV": '"development"' },
  });
  return spawnSync(process.execPath, ["-"], {
    input: outputFiles[0].text,
    encoding: "utf8",
  });
}
