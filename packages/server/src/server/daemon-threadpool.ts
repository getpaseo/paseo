import { stat } from "node:fs/promises";
import os from "node:os";

// libuv sizes its threadpool from UV_THREADPOOL_SIZE once, at the first pool request. The daemon
// worker starts with Paseo's default, then removes it so agents and terminals do not inherit it.
const SIZE_KEY = "UV_THREADPOOL_SIZE";
const DEFAULT_MARKER = "PASEO_INTERNAL_DEFAULT_UV_THREADPOOL_SIZE";
// libuv's own 4 threads let a burst of fsyncs stall every other file read and DNS lookup.
const MIN_DEFAULT_SIZE = 16;
const MAX_DEFAULT_SIZE = 32;

/** The environment to spawn the daemon worker with. A size the user set is left alone. */
export function withDefaultThreadpoolSize({
  env,
  platform = process.platform,
  parallelism = os.availableParallelism(),
}: {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  parallelism?: number;
}): NodeJS.ProcessEnv {
  const workerEnv = { ...env };
  delete workerEnv[DEFAULT_MARKER];
  const keys = sizeKeys(workerEnv, platform);
  // libuv starts a single thread for a blank value, so blank counts as unset.
  if (keys.some((key) => workerEnv[key]?.trim())) {
    return workerEnv;
  }
  for (const key of keys) {
    delete workerEnv[key];
  }
  workerEnv[SIZE_KEY] = String(Math.min(MAX_DEFAULT_SIZE, Math.max(MIN_DEFAULT_SIZE, parallelism)));
  workerEnv[DEFAULT_MARKER] = "1";
  return workerEnv;
}

/** Call in the worker before anything copies its environment. */
export async function startThreadpoolAndDropDefaultSize({
  env = process.env,
  platform = process.platform,
}: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
} = {}): Promise<void> {
  if (!env[DEFAULT_MARKER]) {
    return;
  }
  // Any pool request creates all the threads. Removing the size before one leaves libuv at 4.
  await stat(process.execPath);
  for (const key of sizeKeys(env, platform)) {
    delete env[key];
  }
  delete env[DEFAULT_MARKER];
}

// Windows names are case-insensitive, and a copy of process.env no longer is.
function sizeKeys(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  return Object.keys(env).filter(
    (key) => (platform === "win32" ? key.toUpperCase() : key) === SIZE_KEY,
  );
}
