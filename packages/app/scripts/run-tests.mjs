import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const vitestEntry = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");

// Running unit tests separately and splitting the browser project across two shards keeps each
// Chromium instance bounded (paired with VITEST_CHROMIUM_GC_DISK_THRESHOLD_GB=Infinity below); on
// CI runners (4 CPUs, 16 GiB RAM) running both shards in one parallel wave with isolated Vite cache
// dirs gives each Chromium two cores without waiting for a second wave.
const BROWSER_SHARDS = 2;
const CI_BROWSER_CONCURRENCY = 2;

// Vitest loads each browser test file in a fresh iframe that revalidates the module graph as 304s,
// and Chromium keeps a 2 MiB shared-memory mapping per 304 until the renderer's next major GC. Once
// a renderer maps 32 GiB, Chromium closes every websocket on the page with 1001 and Vitest reports
// "Browser connection was closed while running tests". Vitest garbage-collects the page between
// files, but only when the temp dir has under this many GiB free, and these mappings never touch
// disk. https://github.com/vitest-dev/vitest/issues/12024
const vitestEnv = { ...process.env, VITEST_CHROMIUM_GC_DISK_THRESHOLD_GB: "Infinity" };

function runVitestSync(vitestArgs) {
  const result = spawnSync(process.execPath, [vitestEntry, "run", ...vitestArgs], {
    env: vitestEnv,
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

function pipePrefixed(readable, writable, prefix) {
  let remainder = "";
  readable.on("data", (chunk) => {
    const text = remainder + chunk.toString("utf8");
    const lines = text.split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      writable.write(`${prefix}${line}\n`);
    }
  });
  readable.on("end", () => {
    if (remainder.length > 0) {
      writable.write(`${prefix}${remainder}\n`);
      remainder = "";
    }
  });
}

function runVitestStreaming(vitestArgs, env, prefix) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vitestEntry, "run", ...vitestArgs], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pipePrefixed(child.stdout, process.stdout, prefix);
    pipePrefixed(child.stderr, process.stderr, prefix);
    child.on("error", reject);
    child.on("close", (status) => {
      resolve(status ?? 1);
    });
  });
}

function runSequence(invocations) {
  let exitCode = 0;
  for (const vitestArgs of invocations) {
    const status = runVitestSync(vitestArgs);
    if (status !== 0 && exitCode === 0) {
      exitCode = status;
    }
  }
  return exitCode;
}

async function runBrowserShards() {
  const invocations = Array.from({ length: BROWSER_SHARDS }, (_, index) => [
    "--project",
    "browser",
    `--shard=${index + 1}/${BROWSER_SHARDS}`,
  ]);

  if (!process.env.CI) {
    return runSequence(invocations);
  }

  const cacheDirs = invocations.map(() => mkdtempSync(join(tmpdir(), "paseo-app-vitest-cache-")));
  try {
    const statuses = Array.from({ length: invocations.length }, () => 0);
    let nextIndex = 0;
    const workerCount = Math.min(CI_BROWSER_CONCURRENCY, invocations.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < invocations.length) {
          const index = nextIndex++;
          statuses[index] = await runVitestStreaming(
            invocations[index],
            {
              ...vitestEnv,
              PASEO_VITEST_CACHE_DIR: cacheDirs[index],
            },
            `[browser ${index + 1}/${BROWSER_SHARDS}] `,
          );
        }
      }),
    );
    return statuses.find((status) => status !== 0) ?? 0;
  } finally {
    for (const dir of cacheDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

const args = process.argv.slice(2);
let exitCode = 0;

if (args.length === 0) {
  const unitExit = runVitestSync(["--project", "unit"]);
  const browserExit = await runBrowserShards();
  exitCode = unitExit !== 0 ? unitExit : browserExit;
} else if (args.length === 2 && args[0] === "--project" && args[1] === "browser") {
  exitCode = await runBrowserShards();
} else {
  exitCode = runSequence([args]);
}

if (exitCode !== 0) {
  process.exit(exitCode);
}
