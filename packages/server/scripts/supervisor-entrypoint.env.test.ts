import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { withDefaultThreadpoolSize } from "../src/server/daemon-threadpool.js";
import {
  resolveSherpaLoaderEnv,
  sherpaLoaderEnvKey,
} from "../src/server/speech/providers/local/sherpa/sherpa-runtime-env.js";
import { createTempDir } from "../src/test-utils/temp-dir.js";

const loaderKey = sherpaLoaderEnvKey();
const loaderEnv = resolveSherpaLoaderEnv();

// Boots the real supervisor with a module preloaded into the daemon worker, and returns what that
// module reports. The module body runs inside the worker and calls report(value).
async function reportFromDaemonWorker({
  workerModule,
  env,
}: {
  workerModule: string;
  env: NodeJS.ProcessEnv;
}): Promise<unknown> {
  const root = await createTempDir("paseo-supervisor-env-");
  const reportPath = path.join(root, "worker-report.json");
  const preloadPath = path.join(root, "worker-preload.mjs");
  await writeFile(
    preloadPath,
    `
    import { renameSync, writeFileSync } from "node:fs";
    const root = ${JSON.stringify(root)};
    function report(value) {
      writeFileSync(${JSON.stringify(`${reportPath}.tmp`)}, JSON.stringify(value));
      renameSync(${JSON.stringify(`${reportPath}.tmp`)}, ${JSON.stringify(reportPath)});
    }
    if (/daemon-worker\\.(ts|js)$/.test(process.argv[1] ?? "")) {
      ${workerModule}
    }
  `,
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      fileURLToPath(new URL("./supervisor-entrypoint.ts", import.meta.url)),
      "--dev",
    ],
    {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: {
        ...env,
        HOME: root,
        USERPROFILE: root,
        PASEO_HOME: path.join(root, "home"),
        PASEO_LISTEN: "127.0.0.1:0",
        PASEO_RELAY_ENABLED: "0",
        PASEO_DICTATION_ENABLED: "0",
        PASEO_VOICE_MODE_ENABLED: "0",
        PASEO_NODE_INSPECT: "0",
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
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await expect
      .poll(async () => readFile(reportPath, "utf8").catch(() => null), { timeout: 45_000 })
      .not.toBeNull()
      .catch((error: unknown) => {
        throw new Error(`The daemon worker did not report:\n${output}`, { cause: error });
      });
    return JSON.parse(await readFile(reportPath, "utf8"));
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
}

function parentEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("PASEO_") && key.toUpperCase() !== "UV_THREADPOOL_SIZE",
    ),
  );
}

// Once the daemon is ready, reports the threadpool variables a child of the worker inherits, and on
// POSIX whether a stat completes while all but one of `poolSize` threads are blocked.
function threadpoolProbe(poolSize: number): string {
  const fifoProbe = fileURLToPath(
    new URL("../src/test-utils/threadpool-probe.cjs", import.meta.url),
  );
  return `
    const { execFileSync } = await import("node:child_process");
    const { createRequire } = await import("node:module");
    const { statCompletesWithThreadsBlocked } = createRequire(import.meta.url)(${JSON.stringify(fifoProbe)});
    const threadpoolEnv = (env) =>
      Object.fromEntries(Object.entries(env).filter(([key]) => /uv_threadpool_size/i.test(key)));
    const spawnEnv = threadpoolEnv(process.env);

    async function probe() {
      const statCompleted =
        process.platform === "win32"
          ? null
          : await statCompletesWithThreadsBlocked({ dir: root, blocked: ${poolSize - 1} });
      const childEnv = JSON.parse(
        execFileSync(process.execPath, ["-p", "JSON.stringify(process.env)"], {
          encoding: "utf8",
        }),
      );
      report({ spawnEnv, childEnv: threadpoolEnv(childEnv), statCompleted });
    }

    const send = process.send.bind(process);
    process.send = (message, ...rest) => {
      if (message.type === "paseo:ready") void probe();
      return send(message, ...rest);
    };
  `;
}

const statCompleted = process.platform === "win32" ? null : true;

// Agents and terminals inherit the daemon worker's environment, so the local speech
// runtime's library directory must stay scoped to the speech worker.
test.runIf(loaderKey && loaderEnv)(
  "daemon worker environment does not carry the local speech library directory",
  async () => {
    const env = parentEnv();
    // Start from a parent environment that does not already list the speech library directory.
    const envLoaderKey =
      Object.keys(env).find((key) => key.toLowerCase() === loaderKey!.toLowerCase()) ?? loaderKey!;
    const parentValue = (env[envLoaderKey] ?? "")
      .split(path.delimiter)
      .filter((entry) => entry && entry !== loaderEnv!.libDir)
      .join(path.delimiter);
    env[envLoaderKey] = parentValue;

    const report = await reportFromDaemonWorker({
      env,
      workerModule: `
        report({ value: process.env[${JSON.stringify(loaderKey)}] ?? "" });
        process.exit(0);
      `,
    });

    expect(report).toEqual({ value: parentValue });
  },
  60_000,
);

test("daemon worker runs Paseo's threadpool size and its children do not inherit it", async () => {
  const size = withDefaultThreadpoolSize({ env: {} }).UV_THREADPOOL_SIZE;

  const report = await reportFromDaemonWorker({
    env: parentEnv(),
    workerModule: threadpoolProbe(Number(size)),
  });

  expect(report).toEqual({
    spawnEnv: { UV_THREADPOOL_SIZE: size, PASEO_INTERNAL_DEFAULT_UV_THREADPOOL_SIZE: "1" },
    childEnv: {},
    statCompleted,
  });
}, 60_000);

test("daemon worker and its children keep the user's threadpool size", async () => {
  const report = await reportFromDaemonWorker({
    env: { ...parentEnv(), UV_THREADPOOL_SIZE: "8" },
    workerModule: threadpoolProbe(8),
  });

  expect(report).toEqual({
    spawnEnv: { UV_THREADPOOL_SIZE: "8" },
    childEnv: { UV_THREADPOOL_SIZE: "8" },
    statCompleted,
  });
}, 60_000);
