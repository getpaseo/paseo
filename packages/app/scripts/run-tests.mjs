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
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function runBrowserShards() {
  for (let shard = 1; shard <= BROWSER_SHARDS; shard += 1) {
    runVitest(["--project", "browser", `--shard=${shard}/${BROWSER_SHARDS}`]);
  }
}

const args = process.argv.slice(2);

if (args.length === 0) {
  runVitest(["--project", "unit"]);
  runBrowserShards();
} else if (args.length === 2 && args[0] === "--project" && args[1] === "browser") {
  runBrowserShards();
} else {
  runVitest(args);
}
