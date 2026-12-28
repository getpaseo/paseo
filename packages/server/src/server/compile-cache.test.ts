import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { isPlatform } from "../test-utils/platform.js";
import { createTempDir } from "../test-utils/temp-dir.js";
import { enableCompileCache, flushCompileCacheAfterReady } from "./compile-cache.js";
import { sourceLoaderExecArgv } from "./source-loader.js";

const MODULE_PATH = fileURLToPath(new URL("./compile-cache.ts", import.meta.url));

afterEach(() => {
  vi.useRealTimers();
});

// The compile cache is process-wide state, so each case that turns it on needs its own process.
function enableInNewProcess(paseoHome: string, modulePath = MODULE_PATH) {
  const script = `
    import { execFileSync } from "node:child_process";
    import { getCompileCacheDir } from "node:module";
    const { enableCompileCache } = await import(${JSON.stringify(pathToFileURL(modulePath).href)});
    enableCompileCache({ PASEO_HOME: ${JSON.stringify(paseoHome)} });
    const childSees = execFileSync(process.execPath, ["-p", "process.env.NODE_COMPILE_CACHE ?? ''"], {
      encoding: "utf8",
    }).trim();
    console.log(JSON.stringify({ directory: getCompileCacheDir() ?? null, childSees }));
  `;
  const env = { ...process.env };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  const run = spawnSync(
    process.execPath,
    [...sourceLoaderExecArgv(MODULE_PATH), "--input-type=module", "-e", script],
    { env, encoding: "utf8" },
  );
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as { directory: string | null; childSees: string };
}

// Windows leaves the cache off.
test.skipIf(isPlatform("win32"))(
  "caches under the Paseo home without handing the cache to child processes",
  async () => {
    const home = await createTempDir("paseo-compile-cache-");

    const { directory, childSees } = enableInNewProcess(home);

    expect(path.dirname(directory ?? "")).toBe(path.join(home, "cache", "compile"));
    expect(childSees).toBe("");
  },
);

test("does not create a Paseo home that does not exist yet", async () => {
  const home = path.join(await createTempDir("paseo-compile-cache-"), "home");

  const { directory } = enableInNewProcess(home);

  expect(directory).toBeNull();
  expect(existsSync(home)).toBe(false);
});

// Node keys the cache by file path, and an AppImage mounts at a new path on every launch.
test("does not cache a program running from an AppImage mount", async () => {
  const home = await createTempDir("paseo-compile-cache-");
  const mount = path.join(await createTempDir("paseo-appimage-"), ".mount_PaseoAbC123");
  await mkdir(mount);
  await writeFile(path.join(mount, "package.json"), '{ "type": "module" }');
  for (const file of ["compile-cache.ts", "paseo-home.ts"]) {
    await copyFile(path.join(path.dirname(MODULE_PATH), file), path.join(mount, file));
  }

  const { directory } = enableInNewProcess(home, path.join(mount, "compile-cache.ts"));

  expect(directory).toBeNull();
});

test("leaves the cache off on Windows and schedules no write", async () => {
  const home = await createTempDir("paseo-compile-cache-");
  vi.useFakeTimers();
  let enabled = false;
  const runtime = {
    enableCompileCache: () => {
      enabled = true;
      return { status: 1 };
    },
    // A NODE_COMPILE_CACHE from the shell has a cache on before Paseo starts.
    getCompileCacheDir: () => "inherited-cache",
    flushCompileCache: () => {},
  };

  enableCompileCache({ PASEO_HOME: home }, runtime, { platform: "win32" });
  flushCompileCacheAfterReady(runtime, { platform: "win32" });

  expect(enabled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test("starts without a cache when its directory cannot be created", async () => {
  const home = await createTempDir("paseo-compile-cache-");
  await writeFile(path.join(home, "cache"), "a file where the cache directory belongs");

  const { directory } = enableInNewProcess(home);

  expect(directory).toBeNull();
});

test("starts on a Node without a compile cache", async () => {
  const home = await createTempDir("paseo-compile-cache-");
  await mkdir(path.join(home, "cache"));
  vi.useFakeTimers();

  enableCompileCache({ PASEO_HOME: home }, {});
  flushCompileCacheAfterReady({});

  expect(() => vi.runAllTimers()).not.toThrow();
});

test("flushes once the daemon has had time to serve its first requests, not at ready", () => {
  vi.useFakeTimers();
  let flushes = 0;

  const runtime = {
    flushCompileCache: () => {
      flushes += 1;
    },
  };

  flushCompileCacheAfterReady(runtime, { platform: "linux" });

  vi.advanceTimersByTime(5_000);
  expect(flushes).toBe(0);
  vi.advanceTimersByTime(5_000);
  expect(flushes).toBe(1);
});

test("keeps running when the flush fails", () => {
  vi.useFakeTimers();

  const runtime = {
    flushCompileCache: () => {
      throw new Error("disk full");
    },
  };

  flushCompileCacheAfterReady(runtime, { platform: "linux" });

  expect(() => vi.runAllTimers()).not.toThrow();
});
