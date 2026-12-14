import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * Remembers the install the app handed to the platform installer, because the app quits right
 * after the handoff and cannot see whether the installer succeeded. The next launch can: a
 * different running version means the install worked, the same version means it did not.
 *
 * While a failed install stands, a silent install of the same target is held back, so a
 * broken installer does not run again at every quit. A newer target or an explicit install
 * still goes ahead.
 *
 * Every method fails open. A missing, damaged or unwritable record is answered as "no failed
 * install". No method rejects.
 */
export interface AppUpdateInstallAttempts {
  /** Loads the record and compares it with the running version. Call once at startup. */
  start(): Promise<void>;
  /** Persists the attempt. Call before the installer is launched. */
  record(attempt: AppUpdateInstallAttempt): Promise<void>;
  /** Forgets the attempt. Call when the installer never started, so there is nothing to find. */
  discard(): Promise<void>;
  /** Whether the last install of this target ended with the app still on the old version. */
  hasFailedInstall(targetVersion: string): Promise<boolean>;
}

export interface AppUpdateInstallAttempt {
  fromVersion: string;
  targetVersion: string;
  /** Epoch milliseconds. */
  attemptedAt: number;
  isSilent: boolean;
  isForceRunAfter: boolean;
}

export interface AppUpdateInstallAttemptsDeps {
  filePath(): string;
  currentVersion(): string;
  reportFailedInstall(attempt: AppUpdateInstallAttempt): void;
  reportError?(error: unknown): void;
}

const AttemptSchema = z.object({
  fromVersion: z.string().min(1),
  targetVersion: z.string().min(1),
  attemptedAt: z.number().finite().nonnegative(),
  isSilent: z.boolean(),
  isForceRunAfter: z.boolean(),
});

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function createAppUpdateInstallAttempts(
  deps: AppUpdateInstallAttemptsDeps,
): AppUpdateInstallAttempts {
  let failedInstall: AppUpdateInstallAttempt | null = null;
  let loaded = false;
  let operationQueue: Promise<void> = Promise.resolve();

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = operationQueue.then(operation, operation);
    operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function discardRecord(filePath: string): Promise<void> {
    await rm(filePath, { force: true }).catch((error) => deps.reportError?.(error));
  }

  async function readRecord(filePath: string): Promise<AppUpdateInstallAttempt | null> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (!isMissingFileError(error)) deps.reportError?.(error);
      return null;
    }

    try {
      return AttemptSchema.parse(JSON.parse(raw));
    } catch (error) {
      deps.reportError?.(error);
      await discardRecord(filePath);
      return null;
    }
  }

  async function ensureLoaded(): Promise<void> {
    if (loaded) return;
    loaded = true;
    const filePath = deps.filePath();
    const recorded = await readRecord(filePath);
    if (!recorded) return;

    if (recorded.fromVersion !== deps.currentVersion()) {
      await discardRecord(filePath);
      return;
    }
    failedInstall = recorded;
    deps.reportFailedInstall(recorded);
  }

  async function store(attempt: AppUpdateInstallAttempt): Promise<void> {
    const filePath = deps.filePath();
    const tempFilePath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(tempFilePath, `${JSON.stringify(attempt, null, 2)}\n`, "utf8");
      await rename(tempFilePath, filePath);
    } catch (error) {
      deps.reportError?.(error);
      await rm(tempFilePath, { force: true }).catch(() => undefined);
    }
  }

  function guarded<T>(fallback: T, operation: () => Promise<T>): Promise<T> {
    return enqueue(async () => {
      try {
        await ensureLoaded();
        return await operation();
      } catch (error) {
        deps.reportError?.(error);
        return fallback;
      }
    });
  }

  return {
    start: () => guarded(undefined, async () => undefined),
    record: (attempt) =>
      guarded(undefined, async () => {
        failedInstall = null;
        await store(attempt);
      }),
    discard: () =>
      guarded(undefined, async () => {
        failedInstall = null;
        await discardRecord(deps.filePath());
      }),
    hasFailedInstall: (targetVersion) =>
      guarded(false, async () => failedInstall?.targetVersion === targetVersion),
  };
}
