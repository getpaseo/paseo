import { promises as fs } from "node:fs";
import path from "node:path";

export const WINDOWS_CLI_FORWARD_TARGET = "paseo.target";

const WINDOWS_CLI_BACKUP_PATTERN = /^paseo\.exe\.\d+\.\d+\.old$/;

export function legacyWindowsCmdTrampoline(shimPath: string): string {
  return [
    "@echo off",
    `set "BUNDLED_CLI=${shimPath}"`,
    `if not exist "%BUNDLED_CLI%" (`,
    `  echo Paseo CLI not found at %BUNDLED_CLI% — is Paseo installed? 1>&2`,
    `  exit /b 1`,
    `)`,
    `call "%BUNDLED_CLI%" %*`,
    `exit /b %errorlevel%`,
  ].join("\r\n");
}

export function windowsCliForwardTargetContents(shimPath: string): string {
  return `${shimPath}\r\n`;
}

export function isWindowsCliForwardTarget(contents: string, shimPath: string): boolean {
  return contents.replace(/^\uFEFF/, "").trim() === shimPath;
}

export function canReplaceWindowsCliExecutable(
  targetExists: boolean,
  ownInstall: boolean,
): boolean {
  return !targetExists || ownInstall;
}

export function isLegacyWindowsCliTrampoline(contents: string, bundledExePath: string): boolean {
  const legacyShim = path.win32.join(path.win32.dirname(bundledExePath), "paseo.cmd");
  return contents.replace(/^\uFEFF/, "") === legacyWindowsCmdTrampoline(legacyShim);
}

async function pathOrSymlinkExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

function isWindowsLockError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY";
}

function windowsCliBackupPath(targetPath: string): string {
  return `${targetPath}.${process.pid}.${Date.now()}.old`;
}

async function fileBytesMatch(sourcePath: string, targetPath: string): Promise<boolean> {
  try {
    const [source, target] = await Promise.all([fs.readFile(sourcePath), fs.readFile(targetPath)]);
    return source.equals(target);
  } catch {
    return false;
  }
}

/**
 * Replaces the installed exe around Windows' lock on a running image: an identical file is
 * left alone, a different one is renamed aside first (rename works while the exe runs), and
 * the parked backup is deleted best-effort because a running image stays undeletable until
 * it exits.
 */
export async function replaceWindowsCliExecutable(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  if (await fileBytesMatch(sourcePath, targetPath)) {
    return;
  }

  const targetExists = await pathOrSymlinkExists(targetPath);
  const backupPath = windowsCliBackupPath(targetPath);
  if (targetExists) {
    await fs.rename(targetPath, backupPath);
  }
  try {
    await fs.copyFile(sourcePath, targetPath);
  } catch (error) {
    if (targetExists) {
      try {
        await fs.rename(backupPath, targetPath);
      } catch {
        // Restoring the backup is best-effort; the copy error is the one to report.
      }
    }
    throw error;
  }
  if (targetExists) {
    await deleteWindowsCliFile(backupPath);
  }
}

/**
 * Removes the installed exe. A running image cannot be deleted but can be renamed, so it is
 * parked as a backup that a later install or uninstall sweep removes.
 */
export async function removeWindowsCliExecutable(targetPath: string): Promise<void> {
  try {
    await fs.unlink(targetPath);
    return;
  } catch (error) {
    if (!isWindowsLockError(error)) {
      throw error;
    }
  }
  await fs.rename(targetPath, windowsCliBackupPath(targetPath));
}

/** Deletes leftover `paseo.exe.<pid>.<ts>.old` backups next to the installed exe. */
export async function cleanupWindowsCliBackups(targetPath: string): Promise<void> {
  const dir = path.dirname(targetPath);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (WINDOWS_CLI_BACKUP_PATTERN.test(entry)) {
      await deleteWindowsCliFile(path.join(dir, entry));
    }
  }
}

async function deleteWindowsCliFile(p: string): Promise<void> {
  try {
    await fs.unlink(p);
  } catch {
    // Best-effort: a running image stays undeletable until it exits.
  }
}
