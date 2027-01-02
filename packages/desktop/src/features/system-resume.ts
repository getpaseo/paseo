import { BrowserWindow, powerMonitor } from "electron";

export const SYSTEM_RESUMED_EVENT = "paseo:event:system-resumed";

interface ResumeSource {
  on(event: "resume" | "unlock-screen", listener: () => void): unknown;
  off(event: "resume" | "unlock-screen", listener: () => void): unknown;
}

interface ResumeTarget {
  isDestroyed(): boolean;
  webContents: { send(channel: string, payload: unknown): void };
}

/**
 * Tells every window that the machine woke up. A window that stayed visible across a sleep gets
 * no visibility change, and its daemon sockets may have died silently; the renderer verifies them
 * at once instead of waiting for the liveness heartbeat.
 */
export function registerSystemResumeForwarding(
  source: ResumeSource = powerMonitor,
  listWindows: () => readonly ResumeTarget[] = () => BrowserWindow.getAllWindows(),
): () => void {
  const forward = () => {
    for (const win of listWindows()) {
      if (!win.isDestroyed()) win.webContents.send(SYSTEM_RESUMED_EVENT, {});
    }
  };
  source.on("resume", forward);
  source.on("unlock-screen", forward);
  return () => {
    source.off("resume", forward);
    source.off("unlock-screen", forward);
  };
}
