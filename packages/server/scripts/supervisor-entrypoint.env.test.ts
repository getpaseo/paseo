import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import {
  resolveSherpaLoaderEnv,
  sherpaLoaderEnvKey,
} from "../src/server/speech/providers/local/sherpa/sherpa-runtime-env.js";

const loaderKey = sherpaLoaderEnvKey();
const loaderEnv = resolveSherpaLoaderEnv();

async function readWorkerEnv(name: string, overrides: NodeJS.ProcessEnv): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-supervisor-env-"));
  const reportPath = path.join(root, "worker-env.json");
  const preloadPath = path.join(root, "report-worker-env.mjs");
  await writeFile(
    preloadPath,
    `
    import { writeFileSync } from "node:fs";
    if (/daemon-worker\\.(ts|js)$/.test(process.argv[1] ?? "")) {
      writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ value: process.env[${JSON.stringify(name)}] ?? "" }));
      process.exit(0);
    }
  `,
  );
  const child = spawn(
    process.execPath,
    ["--import", "tsx", fileURLToPath(new URL("./supervisor-entrypoint.ts", import.meta.url))],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
        ),
        ...overrides,
        HOME: root,
        USERPROFILE: root,
        PASEO_HOME: path.join(root, "home"),
        NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    await expect
      .poll(async () => readFile(reportPath, "utf8").catch(() => null), {
        timeout: 20_000,
        message: output,
      })
      .not.toBeNull();
    const report = JSON.parse(await readFile(reportPath, "utf8")) as { value: string };
    return report.value;
  } finally {
    if (child.exitCode === null) {
      const closed = new Promise((resolve) => child.once("close", resolve));
      child.kill("SIGKILL");
      await closed;
    }
    await rm(root, { recursive: true, force: true });
  }
}

// Agents and terminals inherit the daemon worker's environment, so the local speech
// runtime's library directory must stay scoped to the speech worker.
test.runIf(loaderKey && loaderEnv)(
  "daemon worker environment does not carry the local speech library directory",
  async () => {
    const envLoaderKey =
      Object.keys(process.env).find((key) => key.toLowerCase() === loaderKey!.toLowerCase()) ??
      loaderKey!;
    const parentValue = (process.env[envLoaderKey] ?? "")
      .split(path.delimiter)
      .filter((entry) => entry && entry !== loaderEnv!.libDir)
      .join(path.delimiter);
    expect(await readWorkerEnv(loaderKey!, { [envLoaderKey]: parentValue })).toBe(parentValue);
  },
  30_000,
);

test.skipIf(process.platform === "win32")(
  "daemon worker adds packaged process tools to the launcher's PATH",
  async () => {
    const processToolsPath = "/package/process-tools/bin";
    const launcherPath = "/provider/bin";

    expect(
      await readWorkerEnv("PATH", {
        PATH: launcherPath,
        PASEO_PROCESS_TOOLS_PATH: processToolsPath,
      }),
    ).toBe([processToolsPath, launcherPath].join(path.delimiter));
  },
  30_000,
);
