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
// 16 GiB RAM) the three single-browser shards run concurrently with isolated Vite cache dirs.
const BROWSER_SHARDS = 3;

function runVitestSync(vitestArgs) {
  const result = spawnSync(process.execPath, [vitestEntry, "run", ...vitestArgs], {
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

function runVitestBuffered(vitestArgs, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vitestEntry, "run", ...vitestArgs], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push({ stream: process.stdout, chunk }));
    child.stderr.on("data", (chunk) => chunks.push({ stream: process.stderr, chunk }));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({ status: status ?? 1, chunks });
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
    const results = await Promise.all(
      invocations.map((vitestArgs, index) =>
        runVitestBuffered(vitestArgs, {
          ...process.env,
          PASEO_VITEST_CACHE_DIR: cacheDirs[index],
        }),
      ),
    );
    let exitCode = 0;
    for (const [index, result] of results.entries()) {
      process.stdout.write(`\n--- app browser shard ${index + 1}/${BROWSER_SHARDS} ---\n`);
      for (const { stream, chunk } of result.chunks) {
        stream.write(chunk);
      }
      if (result.status !== 0 && exitCode === 0) {
        exitCode = result.status;
      }
    }
    return exitCode;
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
