import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const vitestEntry = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");

// Vitest isolates each browser test file in a fresh ?browserv= iframe inside one Chromium page,
// so running all ~108 browser files in one process grows the single renderer past ~1.7 GiB and
// drops the browser connection on CI runners. Running unit tests separately and splitting the
// browser project across three shards keeps each Chromium instance bounded; on CI runners (4 CPUs,
// 16 GiB RAM) running two shards at a time with isolated Vite cache dirs gives each Chromium two
// cores without starving rendering tests.
const BROWSER_SHARDS = 3;
const CI_BROWSER_CONCURRENCY = 2;

function runVitestSync(vitestArgs) {
  const result = spawnSync(process.execPath, [vitestEntry, "run", ...vitestArgs], {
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
              ...process.env,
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
