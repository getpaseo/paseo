import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import {
  compileCachePathOf,
  compileCacheReadOf,
} from "../../server/src/test-utils/compile-cache-report.js";
import { isPlatform } from "../../server/src/test-utils/platform.js";

const CLI_ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function runCliVersion(paseoHome: string): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PASEO_HOME: paseoHome,
    NODE_DEBUG_NATIVE: "COMPILE_CACHE",
  };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const run = spawnSync(process.execPath, ["--import", TSX, CLI_ENTRY, "--version"], {
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  expect(run.status, run.stderr).toBe(0);
  return run.stderr;
}

// Windows leaves the cache off.
test.skipIf(isPlatform("win32"))(
  "the CLI caches its command code under the Paseo home",
  async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-compile-cache-"));
    try {
      const first = runCliVersion(home);
      // Node's write message shares stderr with other writers and can arrive torn, so look for
      // the entry it said it would read.
      const entry = compileCachePathOf("src/run.ts").exec(first)?.[1] ?? "";
      expect(existsSync(entry), first).toBe(true);
      const second = runCliVersion(home);

      expect(second).toMatch(compileCacheReadOf("src/run.ts"));
      expect(existsSync(path.join(home, "cache", "compile"))).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  60_000,
);

test("the CLI does not create a Paseo home that does not exist yet", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-cli-compile-cache-"));
  try {
    const home = path.join(root, "home");

    runCliVersion(home);

    expect(existsSync(home)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
