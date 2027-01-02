import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

interface HandoffLogger {
  info(message: string, details: object): void;
  warn(message: string): void;
}

// The detached installer may still be running. A version observation is not an exit status.
export function createWindowsUpdateHandoff(
  directory: string,
  currentVersion: string,
  log: HandoffLogger,
) {
  const marker = path.join(directory, "windows-update-handoff.version");
  return {
    record(): void {
      // Electron does not wait for asynchronous work in before-quit-for-update.
      try {
        writeFileSync(marker, currentVersion, { flag: "wx" });
      } catch {
        log.warn("[auto-updater] could not record update handoff");
      }
    },
    report(): void {
      try {
        const previousVersion = readFileSync(marker, "utf8");
        unlinkSync(marker);
        if (!/^\d+\.\d+\.\d+[-+.\w]*$/.test(previousVersion)) {
          log.warn("[auto-updater] invalid update handoff version");
          return;
        }
        log.info("[auto-updater] first launch after update handoff", {
          previousVersion,
          currentVersion,
          versionChanged: previousVersion !== currentVersion,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          log.warn("[auto-updater] could not read or clear update handoff");
        }
      }
    },
  };
}
