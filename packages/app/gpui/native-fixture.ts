import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const project = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(project, "../../..");

export interface NativeFixtureRun {
  /** Fixture entry file in this directory, bundled for the desktop platform. */
  fixture: string;
  /** Directory-name prefix under `.artifacts/gpui/`. */
  name: string;
  /** JSON-serialisable values the bundle reads from `globalThis` before it loads. */
  globals: Record<string, unknown>;
  /** Console line that ends a passing run. A line containing `failMarker` fails it. */
  completeMarker: string;
  failMarker: string;
  timeoutMs: number;
  /** Lower the descriptor limit, as Finder launches the app with. */
  descriptorLimit?: number;
}

/**
 * Bundles a fixture with the app's Metro config and runs it in the compiled
 * GPUI binary (V8), resolving with everything the app printed.
 */
export async function runNativeFixture(binary: string, run: NativeFixtureRun): Promise<string> {
  mkdirSync(path.join(root, ".artifacts/gpui"), { recursive: true });
  const artifacts = mkdtempSync(path.join(root, ".artifacts/gpui", `${run.name}-`));
  const bundle = path.join(artifacts, "regression.bundle");
  execFileSync(
    process.execPath,
    [
      "node_modules/react-native/cli.js",
      "bundle",
      "--platform",
      "desktop",
      "--entry-file",
      run.fixture,
      "--config",
      "desktop/metro.config.js",
      "--bundle-output",
      bundle,
      "--dev",
      "false",
      "--max-workers",
      "1",
    ],
    { cwd: project, env: { ...process.env, PASEO_RENDERER: "gpui" }, timeout: 300_000 },
  );
  const prelude = Object.entries(run.globals)
    .map(([key, value]) => `globalThis.${key} = ${JSON.stringify(value)};\n`)
    .join("");
  writeFileSync(bundle, `${prelude}${readFileSync(bundle, "utf8")}`);

  const limit = run.descriptorLimit ? `ulimit -n ${run.descriptorLimit}; ` : "";
  const app = spawn("/bin/sh", ["-c", `${limit}exec "$@"`, "gpui-test", binary], {
    env: {
      ...process.env,
      RN_GPUI_BUNDLE: bundle,
      RN_GPUI_APP_ID: `sh.paseo.gpui.${run.name}-test`,
      XDG_DATA_HOME: path.join(artifacts, "data"),
      // macOS and Windows ignore XDG_DATA_HOME; this keeps each run on its own saved hosts everywhere.
      RN_GPUI_APP_DATA_DIR: path.join(artifacts, "app-data"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Native ${run.name} test timed out:\n${output}`)),
        run.timeoutMs,
      );
      const collect = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes(run.completeMarker)) {
          clearTimeout(timeout);
          resolve();
        } else if (output.includes(run.failMarker)) {
          clearTimeout(timeout);
          reject(new Error(output));
        }
      };
      app.stdout.on("data", collect);
      app.stderr.on("data", collect);
      app.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      app.once("exit", (code, signal) => {
        clearTimeout(timeout);
        reject(new Error(`Native process exited (${code}, ${signal}):\n${output}`));
      });
    });
    return output;
  } finally {
    writeFileSync(path.join(artifacts, "native.log"), output);
    app.kill("SIGTERM");
  }
}
