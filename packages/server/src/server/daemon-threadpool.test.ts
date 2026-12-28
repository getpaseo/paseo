import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  startThreadpoolAndDropDefaultSize,
  withDefaultThreadpoolSize,
} from "./daemon-threadpool.js";
import { createTempDir } from "../test-utils/temp-dir.js";

const MARKER = "PASEO_INTERNAL_DEFAULT_UV_THREADPOOL_SIZE";
const require = createRequire(import.meta.url);
function workerEnvFor(
  env: NodeJS.ProcessEnv,
  {
    platform = "linux",
    parallelism = 16,
  }: { platform?: NodeJS.Platform; parallelism?: number } = {},
) {
  return withDefaultThreadpoolSize({ env, platform, parallelism });
}

describe("withDefaultThreadpoolSize", () => {
  test.each([
    [1, "16"],
    [4, "16"],
    [16, "16"],
    [24, "24"],
    [32, "32"],
    [52, "32"],
    [128, "32"],
  ])("sizes the pool for %i available cores", (parallelism, size) => {
    expect(workerEnvFor({}, { parallelism })).toEqual({
      UV_THREADPOOL_SIZE: size,
      [MARKER]: "1",
    });
  });

  // libuv starts a single thread for a blank value.
  test.each(["", "  "])("replaces the blank value %j", (blank) => {
    expect(workerEnvFor({ UV_THREADPOOL_SIZE: blank })).toEqual({
      UV_THREADPOOL_SIZE: "16",
      [MARKER]: "1",
    });
  });

  test.each(["8", "64"])("keeps the user's value %s unmarked", (size) => {
    expect(workerEnvFor({ UV_THREADPOOL_SIZE: size })).toEqual({
      UV_THREADPOOL_SIZE: size,
    });
  });

  test("drops an inherited marker when the user set a value", () => {
    expect(workerEnvFor({ UV_THREADPOOL_SIZE: "8", [MARKER]: "1" })).toEqual({
      UV_THREADPOOL_SIZE: "8",
    });
  });

  test("keeps the user's value under any casing on Windows", () => {
    expect(workerEnvFor({ Uv_ThreadPool_Size: "8" }, { platform: "win32" })).toEqual({
      Uv_ThreadPool_Size: "8",
    });
  });

  test("replaces a blank value under any casing on Windows", () => {
    expect(workerEnvFor({ uv_threadpool_size: " " }, { platform: "win32" })).toEqual({
      UV_THREADPOOL_SIZE: "16",
      [MARKER]: "1",
    });
  });

  test("treats another casing as an unrelated variable outside Windows", () => {
    expect(workerEnvFor({ uv_threadpool_size: "8" })).toEqual({
      uv_threadpool_size: "8",
      UV_THREADPOOL_SIZE: "16",
      [MARKER]: "1",
    });
  });

  test("leaves the caller's environment untouched", () => {
    const env = { UV_THREADPOOL_SIZE: "" };

    workerEnvFor(env);

    expect(env).toEqual({ UV_THREADPOOL_SIZE: "" });
  });
});

describe("startThreadpoolAndDropDefaultSize", () => {
  test("removes Paseo's default and its marker", async () => {
    const env = { PATH: "/bin", UV_THREADPOOL_SIZE: "16", [MARKER]: "1" };

    await startThreadpoolAndDropDefaultSize({ env, platform: "linux" });

    expect(env).toEqual({ PATH: "/bin" });
  });

  test("removes the default under any casing on Windows", async () => {
    const env = { Uv_Threadpool_Size: "16", [MARKER]: "1" };

    await startThreadpoolAndDropDefaultSize({ env, platform: "win32" });

    expect(env).toEqual({});
  });

  test("keeps a value that carries no marker", async () => {
    const env = { UV_THREADPOOL_SIZE: "8" };

    await startThreadpoolAndDropDefaultSize({ env, platform: "linux" });

    expect(env).toEqual({ UV_THREADPOOL_SIZE: "8" });
  });

  // Module loading creates the threads before the daemon worker's main() runs, so only a process
  // that has made no pool request shows whether the call makes one itself.
  test.skipIf(process.platform === "win32")(
    "creates the threads before removing the size",
    async () => {
      const dir = await createTempDir("paseo-threadpool-");
      const modulePath = fileURLToPath(new URL("./daemon-threadpool.ts", import.meta.url));
      const probePath = fileURLToPath(
        new URL("../test-utils/threadpool-probe.cjs", import.meta.url),
      );
      const script = `
      require(${JSON.stringify(require.resolve("tsx/cjs"))});
      const { startThreadpoolAndDropDefaultSize } = require(${JSON.stringify(modulePath)});
      const { statCompletesWithThreadsBlocked } = require(${JSON.stringify(probePath)});
      startThreadpoolAndDropDefaultSize().then(async () => {
        console.log(await statCompletesWithThreadsBlocked({ dir: ${JSON.stringify(dir)}, blocked: 15 }));
      });
    `;
      const output = execFileSync(process.execPath, ["-e", script], {
        // Writing tsx's transform cache would itself make a pool request.
        env: { ...process.env, TSX_DISABLE_CACHE: "1", UV_THREADPOOL_SIZE: "16", [MARKER]: "1" },
        encoding: "utf8",
      });

      expect(output.trim()).toBe("true");
    },
  );
});
