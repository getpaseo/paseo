import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const vitestEntry = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");

// Vitest isolates each browser test file in a fresh ?browserv= iframe inside one Chromium page,
// so running all ~108 browser files in one process grows the single renderer past ~1.7 GiB and
// drops the browser connection on CI runners. Running unit tests separately and splitting the
// browser project across three sequential shards keeps each Chromium instance bounded.
const BROWSER_SHARDS = 3;

function runVitest(vitestArgs) {
  const result = spawnSync(process.execPath, [vitestEntry, "run", ...vitestArgs], {
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  return result.status ?? 1;
}

function runSequence(invocations) {
  let exitCode = 0;
  for (const vitestArgs of invocations) {
    const status = runVitest(vitestArgs);
    if (status !== 0 && exitCode === 0) {
      exitCode = status;
    }
  }
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

function browserShardInvocations() {
  return Array.from({ length: BROWSER_SHARDS }, (_, index) => [
    "--project",
    "browser",
    `--shard=${index + 1}/${BROWSER_SHARDS}`,
  ]);
}

const args = process.argv.slice(2);

if (args.length === 0) {
  runSequence([["--project", "unit"], ...browserShardInvocations()]);
} else if (args.length === 2 && args[0] === "--project" && args[1] === "browser") {
  runSequence(browserShardInvocations());
} else {
  runSequence([args]);
}
