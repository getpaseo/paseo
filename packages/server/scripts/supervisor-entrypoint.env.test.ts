import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { withDefaultThreadpoolSize } from "../src/server/daemon-threadpool.js";
import { getPidLockInfo } from "../src/server/pid-lock.js";
import {
  resolveSherpaLoaderEnv,
  sherpaLoaderEnvKey,
} from "../src/server/speech/providers/local/sherpa/sherpa-runtime-env.js";
import { createIsolatedTestDaemonEnv } from "../src/test-utils/isolated-daemon-env.mjs";
import { spawnIsolatedSupervisor } from "../src/test-utils/isolated-supervisor.js";
import { createTempDir } from "../src/test-utils/temp-dir.js";

const loaderKey = sherpaLoaderEnvKey();
const loaderEnv = resolveSherpaLoaderEnv();

// Boots the real supervisor with a module preloaded into the daemon worker, and returns what that
// module reports. The module body runs inside the worker, calls report(value), and can wait for
// daemonReady().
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
  const readyPath = path.join(root, "daemon-ready");
  await writeFile(
    preloadPath,
    `
    import { existsSync, renameSync, writeFileSync } from "node:fs";
    const root = ${JSON.stringify(root)};
    function report(value) {
      writeFileSync(${JSON.stringify(`${reportPath}.tmp`)}, JSON.stringify(value));
      renameSync(${JSON.stringify(`${reportPath}.tmp`)}, ${JSON.stringify(reportPath)});
    }
    // Polls synchronously, so that waiting leaves the threadpool idle.
    function daemonReady() {
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          if (!existsSync(${JSON.stringify(readyPath)})) return;
          clearInterval(timer);
          resolve();
        }, 20);
      });
    }
    if (/daemon-worker\\.(ts|js)$/.test(process.argv[1] ?? "")) {
      ${workerModule}
    }
  `,
  );
  const supervisor = spawnIsolatedSupervisor({
    home: root,
    env: { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}` },
  });
  const child = supervisor.process;
  let hasClosed = false;
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      hasClosed = true;
      resolve();
    }),
  );
  try {
    await expect
      .poll(
        async () => {
          // Sampled first, so a report written just before the exit is still found.
          const exited = hasClosed;
          // The PID record gains a listen address once the supervisor sees the worker ready.
          if ((await getPidLockInfo(root))?.listen) await writeFile(readyPath, "");
          return exited || existsSync(reportPath);
        },
        { timeout: 45_000 },
      )
      .toBe(true);
    return JSON.parse(await readFile(reportPath, "utf8"));
  } catch (error) {
    throw new Error(`The daemon worker did not report. ${supervisor.diagnostics()}`, {
      cause: error,
    });
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
}

function parentEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "UV_THREADPOOL_SIZE"),
  );
}

// Reports the size the worker was spawned with. Once the daemon is ready, also reports the
// threadpool variables a child of the worker inherits, and on POSIX whether a stat completes while
// all but one of `poolSize` threads are blocked.
function threadpoolProbe(poolSize: number): string {
  const fifoProbe = fileURLToPath(
    new URL("../src/test-utils/threadpool-probe.cjs", import.meta.url),
  );
  return `
    const { execFileSync } = await import("node:child_process");
    const { createRequire } = await import("node:module");
    const { statCompletesWithThreadsBlocked } = createRequire(import.meta.url)(${JSON.stringify(fifoProbe)});
    const spawnSize = process.env.UV_THREADPOOL_SIZE;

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
      const inherited = Object.entries(childEnv).filter(([key]) => /uv_threadpool_size/i.test(key));
      report({ spawnSize, childEnv: Object.fromEntries(inherited), statCompleted });
    }

    void daemonReady().then(probe);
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
    spawnSize: size,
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
    spawnSize: "8",
    childEnv: { UV_THREADPOOL_SIZE: "8" },
    statCompleted,
  });
}, 60_000);

test("supervisor forks daemon-worker directly under ELECTRON_RUN_AS_NODE=1 without using a packaged desktop runner", async () => {
  const root = await createTempDir("paseo-supervisor-packaged-");
  const home = path.join(root, "home");
  const appRoot = path.join(root, "app");
  const runnerDir = path.join(appRoot, "dist", "daemon");
  const scopeDir = path.join(appRoot, "node_modules", "@getpaseo");
  const linkedServerDir = path.join(scopeDir, "server");
  const serverRoot = fileURLToPath(new URL("../", import.meta.url));
  const reportPath = path.join(root, "worker-report.json");
  const runnerSentinelPath = path.join(root, "decoy-runner-called.json");
  const preloadPath = path.join(root, "worker-preload.mjs");

  await mkdir(home, { recursive: true });
  await mkdir(runnerDir, { recursive: true });
  await mkdir(scopeDir, { recursive: true });
  await symlink(serverRoot, linkedServerDir, "junction");
  await writeFile(
    path.join(runnerDir, "node-entrypoint-runner.js"),
    `
      const { writeFileSync } = require("node:fs");
      writeFileSync(${JSON.stringify(runnerSentinelPath)}, JSON.stringify(process.argv.slice(2)));
      process.exit(42);
    `,
  );
  await writeFile(
    preloadPath,
    `
      import { renameSync, writeFileSync } from "node:fs";
      if (/daemon-worker\\.(ts|js)$/.test(process.argv[1] ?? "")) {
        writeFileSync(
          ${JSON.stringify(`${reportPath}.tmp`)},
          JSON.stringify({
            argv1: process.argv[1],
            args: process.argv.slice(2),
            electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
          }),
        );
        renameSync(${JSON.stringify(`${reportPath}.tmp`)}, ${JSON.stringify(reportPath)});
        process.exit(0);
      }
    `,
  );

  const withoutPaseo = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
  );
  const supervisorEntry = path.join(linkedServerDir, "scripts", "supervisor-main.ts");
  const child = spawn(
    process.execPath,
    ["--preserve-symlinks-main", "--import", "tsx", supervisorEntry, "--no-relay"],
    {
      cwd: serverRoot,
      env: {
        ...createIsolatedTestDaemonEnv(withoutPaseo, home),
        PASEO_HOME: home,
        PASEO_LISTEN: "127.0.0.1:0",
        PASEO_RELAY_ENABLED: "false",
        PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
        PASEO_DICTATION_ENABLED: "0",
        PASEO_VOICE_MODE_ENABLED: "0",
        CI: "true",
        ELECTRON_RUN_AS_NODE: "1",
        NODE_OPTIONS: `--import=${pathToFileURL(preloadPath).href}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += String(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    output += String(chunk);
  });
  let hasClosed = false;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      hasClosed = true;
      resolve();
    });
  });

  try {
    await expect.poll(() => hasClosed || existsSync(reportPath), { timeout: 30_000 }).toBe(true);
    expect(existsSync(runnerSentinelPath), output).toBe(false);
    expect(existsSync(reportPath), output).toBe(true);
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      argv1: string;
      args: string[];
      electronRunAsNode: string | null;
    };
    expect(report.argv1).toMatch(/daemon-worker\.(ts|js)$/);
    expect(report.args).toEqual(["--no-relay"]);
    expect(report.electronRunAsNode).toBe("1");
  } finally {
    if (!hasClosed) {
      child.kill("SIGTERM");
    }
    await closed;
    await rm(linkedServerDir, { force: true }).catch(() => undefined);
  }
}, 45_000);
