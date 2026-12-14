import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * Remembers the install the app handed to the platform installer, because the app quits right
 * after the handoff and cannot see whether the installer succeeded. The next launch can: a
 * different running version means the install worked, the same version means it did not.
 *
 * One failure proves little: a slow install, a system shutdown or a locked file ends the same
 * way. Silent installs of a target are held back only after it has failed
 * `MAX_SILENT_INSTALL_ATTEMPTS` times in a row, so a broken installer does not run again at
 * every quit. A newer target or an explicit install still goes ahead.
 *
 * Every method fails open. A missing, damaged or unwritable record is answered as "no failed
 * install". No method rejects.
 */
export interface AppUpdateInstallAttempts {
  /** Loads the record and compares it with the running version. Call once at startup. */
  start(): Promise<void>;
  /** Persists the attempt. Call before the installer is launched. */
  record(attempt: AppUpdateInstallAttempt): Promise<void>;
  /** Takes back the last `record`. Call when the installer never started. */
  discard(): Promise<void>;
  /** Whether this target's installs failed often enough that a silent install should not run. */
  hasExhaustedSilentInstalls(targetVersion: string): Promise<boolean>;
}

export const MAX_SILENT_INSTALL_ATTEMPTS = 3;

/** What the app hands to `record`. */
export type AppUpdateInstallAttempt = Omit<RecordedInstallAttempt, "attempts">;

export interface AppUpdateInstallAttemptsDeps {
  filePath(): string;
  currentVersion(): string;
  reportFailedInstall(attempt: RecordedInstallAttempt): void;
  reportError?(error: unknown): void;
}

const AttemptSchema = z.object({
  fromVersion: z.string().min(1),
  targetVersion: z.string().min(1),
  /** Epoch milliseconds, within the range a Date can hold. */
  attemptedAt: z.number().int().nonnegative().max(8.64e15),
  isSilent: z.boolean(),
  isForceRunAfter: z.boolean(),
  /** Installs of this target from this version, this one included. */
  attempts: z.number().int().positive(),
});

/** What is stored: an attempt and how many installs of its target have ended unchanged. */
export type RecordedInstallAttempt = z.infer<typeof AttemptSchema>;

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function createAppUpdateInstallAttempts(
  deps: AppUpdateInstallAttemptsDeps,
): AppUpdateInstallAttempts {
  // The newest record: the failure found at startup, or the attempt recorded since.
  let latest: RecordedInstallAttempt | null = null;
  let beforeLatest: RecordedInstallAttempt | null = null;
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

  async function readRecord(filePath: string): Promise<RecordedInstallAttempt | null> {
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
    const filePath = deps.filePath();
    loaded = true;
    const recorded = await readRecord(filePath);
    if (!recorded) return;

    if (recorded.fromVersion !== deps.currentVersion()) {
      await discardRecord(filePath);
      return;
    }
    latest = recorded;
    deps.reportFailedInstall(recorded);
  }

  async function store(attempt: RecordedInstallAttempt): Promise<void> {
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
        const repeated =
          latest?.fromVersion === attempt.fromVersion &&
          latest.targetVersion === attempt.targetVersion;
        beforeLatest = latest;
        latest = { ...attempt, attempts: repeated ? latest!.attempts + 1 : 1 };
        await store(latest);
      }),
    discard: () =>
      guarded(undefined, async () => {
        latest = beforeLatest;
        beforeLatest = null;
        if (latest) {
          await store(latest);
        } else {
          await discardRecord(deps.filePath());
        }
      }),
    hasExhaustedSilentInstalls: (targetVersion) =>
      guarded(
        false,
        async () =>
          latest?.targetVersion === targetVersion && latest.attempts >= MAX_SILENT_INSTALL_ATTEMPTS,
      ),
  };
}
