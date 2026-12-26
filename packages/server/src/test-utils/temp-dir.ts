import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

const RETRYABLE_REMOVAL_CODES = new Set(["EBUSY", "ENOTEMPTY", "EPERM", "EMFILE"]);
const MAX_REMOVAL_ATTEMPTS = 16;
const RETRY_BASE_DELAY_MS = 100;
const SYNC_SLEEP_SIGNAL = new Int32Array(new SharedArrayBuffer(4));

export interface TempDirOptions {
  cleanup?: "test" | "manual";
}

/** Create a unique temporary directory under `os.tmpdir()` resolved to its native realpath. */
export async function createTempDir(prefix: string, options?: TempDirOptions): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), prefix)));
  try {
    registerCleanup(dir, options);
  } catch (error) {
    try {
      await removeTempDir(dir);
    } catch {
      // Preserve the original registration error if fallback cleanup fails.
    }
    throw error;
  }
  return dir;
}

/** Synchronously create a unique temporary directory under `os.tmpdir()` resolved to its native realpath. */
export function createTempDirSync(prefix: string, options?: TempDirOptions): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  try {
    registerCleanup(dir, options);
  } catch (error) {
    try {
      removeTempDirSync(dir);
    } catch {
      // Preserve the original registration error if fallback cleanup fails.
    }
    throw error;
  }
  return dir;
}

/** Recursively remove a directory with Windows-safe backoff for transient lock errors. */
export async function removeTempDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_REMOVAL_ATTEMPTS; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const delayMs = getRetryDelayMs(error, attempt);
      if (delayMs === null) {
        return;
      }
      await delayAsync(delayMs);
    }
  }
}

/** Synchronously remove a directory recursively with Windows-safe backoff for transient lock errors. */
export function removeTempDirSync(dir: string): void {
  for (let attempt = 0; attempt < MAX_REMOVAL_ATTEMPTS; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      const delayMs = getRetryDelayMs(error, attempt);
      if (delayMs === null) {
        return;
      }
      Atomics.wait(SYNC_SLEEP_SIGNAL, 0, 0, delayMs);
    }
  }
}

function registerCleanup(dir: string, options?: TempDirOptions): void {
  if (options?.cleanup !== "manual") {
    onTestFinished(() => removeTempDir(dir));
  }
}

function getRetryDelayMs(error: unknown, attempt: number): number | null {
  const code = getErrorCode(error);
  if (code === "ENOENT") {
    return null;
  }
  if (
    code !== undefined &&
    RETRYABLE_REMOVAL_CODES.has(code) &&
    attempt < MAX_REMOVAL_ATTEMPTS - 1
  ) {
    return RETRY_BASE_DELAY_MS * (attempt + 1);
  }
  throw error;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function delayAsync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
