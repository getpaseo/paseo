import { expect, test } from "vitest";
import { getPidLockInfo } from "../src/server/pid-lock.js";
import { compileCacheReadOf, compileCacheWriteOf } from "../src/test-utils/compile-cache-report.js";
import { spawnIsolatedSupervisor } from "../src/test-utils/isolated-supervisor.js";
import { isPlatform } from "../src/test-utils/platform.js";
import { createTempDir } from "../src/test-utils/temp-dir.js";
import { signalProcessTree } from "../src/utils/tree-kill.js";

// One module from each process that loads only after that process's static imports.
const SUPERVISOR_MODULE = "scripts/supervisor.ts";
const WORKER_MODULE = "src/server/bootstrap.ts";

// Boots the real supervisor, waits for Node to report `expected` for both processes, then kills
// the whole daemon so nothing gets the chance to write at exit.
async function bootUntilNodeReports(home: string, expected: (module: string) => RegExp) {
  const env = { ...process.env, NODE_DEBUG_NATIVE: "COMPILE_CACHE" };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const supervisor = spawnIsolatedSupervisor({ home, env });
  const child = supervisor.process;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const wanted = [expected(SUPERVISOR_MODULE), expected(WORKER_MODULE)];
  const seen = new Set<RegExp>();
  let tail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    const lines = (tail + String(chunk)).split("\n");
    tail = lines.pop() ?? "";
    for (const line of lines) {
      for (const pattern of wanted) {
        if (pattern.test(line)) seen.add(pattern);
      }
    }
  });
  try {
    await expect
      .poll(async () => (await getPidLockInfo(home))?.listen && seen.size, { timeout: 60_000 })
      .toBe(wanted.length);
  } catch (error) {
    throw new Error(`Node never reported ${wanted.join(" and ")}. ${supervisor.diagnostics()}`, {
      cause: error,
    });
  } finally {
    await signalProcessTree(child, "SIGKILL");
    await closed;
  }
}

// Windows leaves the cache off.
test.skipIf(isPlatform("win32"))(
  "a killed daemon leaves a compile cache that its next start reads",
  async () => {
    // Removed last, after both daemons are dead.
    const home = await createTempDir("paseo-supervisor-compile-cache-");

    await bootUntilNodeReports(home, compileCacheWriteOf);
    await bootUntilNodeReports(home, compileCacheReadOf);
  },
  150_000,
);
