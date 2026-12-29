import { existsSync } from "node:fs";
import { expect, test } from "vitest";
import { getPidLockInfo } from "../src/server/pid-lock.js";
import { compileCachePathOf, compileCacheReadOf } from "../src/test-utils/compile-cache-report.js";
import { spawnIsolatedSupervisor } from "../src/test-utils/isolated-supervisor.js";
import { isPlatform } from "../src/test-utils/platform.js";
import { createTempDir } from "../src/test-utils/temp-dir.js";
import { signalProcessTree } from "../src/utils/tree-kill.js";

// One module from each process that loads only after that process's static imports.
const SUPERVISOR_MODULE = "scripts/supervisor.ts";
const WORKER_MODULE = "src/server/bootstrap.ts";

function pendingChecks(listening: boolean, missing: RegExp[], phase: "write" | "reuse") {
  const pending = listening ? [] : ["daemon listener"];
  if (missing.length) pending.push(`cache ${phase} for ${missing.join(" and ")}`);
  return pending.length ? `Waiting for ${pending.join(" and ")}.` : null;
}

test("restart timeout identifies a pending listener after both cache hits", () => {
  expect(pendingChecks(false, [], "reuse")).toBe("Waiting for daemon listener.");
});

// Boots the real supervisor, waits for cache writes or reuse for both processes, then kills
// the whole daemon so nothing gets the chance to write at exit.
async function bootUntilCached(home: string, phase: "write" | "reuse") {
  const expected = phase === "write" ? compileCachePathOf : compileCacheReadOf;
  const env = { ...process.env, NODE_DEBUG_NATIVE: "COMPILE_CACHE" };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const supervisor = spawnIsolatedSupervisor({ home, env });
  const child = supervisor.process;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const wanted = [expected(SUPERVISOR_MODULE), expected(WORKER_MODULE)];
  // Both processes flush together. Their shared stderr can lose native debug output
  // during that burst, so use the paths reported at startup to check the files directly.
  const seen = new Map<RegExp, RegExpExecArray>();
  function ready(pattern: RegExp): boolean {
    const match = seen.get(pattern);
    return !!match && (phase === "reuse" || existsSync(match[1]));
  }
  let tail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    const lines = (tail + String(chunk)).split("\n");
    tail = lines.pop() ?? "";
    for (const line of lines) {
      for (const pattern of wanted) {
        if (seen.has(pattern)) continue;
        const match = pattern.exec(line);
        if (match) seen.set(pattern, match);
      }
    }
  });
  let pending: string | null = null;
  try {
    await expect
      .poll(
        async () => {
          const listening = Boolean((await getPidLockInfo(home))?.listen);
          pending = pendingChecks(
            listening,
            wanted.filter((pattern) => !ready(pattern)),
            phase,
          );
          return pending;
        },
        { timeout: 60_000 },
      )
      .toBeNull();
  } catch (error) {
    throw new Error(`${pending ?? "Startup check failed."} ${supervisor.diagnostics()}`, {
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

    await bootUntilCached(home, "write");
    await bootUntilCached(home, "reuse");
  },
  150_000,
);
