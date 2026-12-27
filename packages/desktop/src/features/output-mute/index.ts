import type { DesktopCommandHandler } from "../../settings/desktop-settings-commands.js";
import {
  onWebContentsDocumentEnd,
  type DocumentLifetimeWebContents,
} from "../../window/document-lifetime.js";
import type { OutputMuteBackend, OutputMuteLog } from "./backend.js";
import { createLinuxOutputMuteBackend } from "./linux-backend.js";
import { createMacOsOutputMuteBackend } from "./macos-backend.js";

export type { OutputMuteLog } from "./backend.js";

/** Keeps this machine's output muted while any window holds a lease. Never rejects. */
export interface OutputMuteReconciler {
  /** Replaces everything a window holds. */
  syncWindowLeases(windowId: number, leaseIds: readonly string[]): Promise<void>;
  /**
   * Drops every lease and settles once the app may quit. On macOS the helper has then taken over: it
   * outlives the app and keeps trying for ten seconds. On Linux nothing outlives the app, so every
   * output that is present has been unmuted or has refused repeatedly, and a headset profile that
   * is not active stays muted.
   */
  restoreAll(): Promise<void>;
}

export interface OutputMuteWebContents extends DocumentLifetimeWebContents {
  readonly id: number;
}

export function createOutputMuteReconciler({
  backend,
  log,
}: {
  backend: OutputMuteBackend;
  log: OutputMuteLog;
}): OutputMuteReconciler {
  const windowsHoldingLeases = new Set<number>();
  // Null once a call fails: whether it took effect is unknown, so the next change asks again.
  let applied: boolean | null = false;
  let converging: Promise<void> | null = null;

  async function applyLatest(): Promise<void> {
    // Let the caller's turn finish so an immediate release cancels out.
    await Promise.resolve();
    let desiredMuted = windowsHoldingLeases.size > 0;
    while (applied !== desiredMuted) {
      const attempted = desiredMuted;
      try {
        await backend.setDesiredMuted(attempted);
        applied = attempted;
      } catch (error) {
        applied = null;
        log.warn(`[output-mute] could not ${attempted ? "mute" : "unmute"} the output`, error);
      }
      desiredMuted = windowsHoldingLeases.size > 0;
      // Retry only for a changed request; a dead backend must not spin.
      if (applied === null && desiredMuted === attempted) break;
    }
    converging = null;
  }

  function converge(): Promise<void> {
    converging ??= applyLatest();
    return converging;
  }

  return {
    syncWindowLeases(windowId, leaseIds) {
      if (leaseIds.length > 0) {
        windowsHoldingLeases.add(windowId);
      } else {
        windowsHoldingLeases.delete(windowId);
      }
      return converge();
    },
    restoreAll() {
      windowsHoldingLeases.clear();
      return converge();
    },
  };
}

export function createSystemOutputMuteReconciler({
  platform,
  macOsHelperPath,
  log,
}: {
  platform: NodeJS.Platform;
  macOsHelperPath: string;
  log: OutputMuteLog;
}): OutputMuteReconciler {
  return createOutputMuteReconciler({
    backend: createSystemBackend(platform, macOsHelperPath, log),
    log,
  });
}

function createSystemBackend(
  platform: NodeJS.Platform,
  macOsHelperPath: string,
  log: OutputMuteLog,
): OutputMuteBackend {
  switch (platform) {
    case "darwin":
      return createMacOsOutputMuteBackend({ helperPath: macOsHelperPath, log });
    case "linux":
      return createLinuxOutputMuteBackend({ log });
    default:
      return { setDesiredMuted: async () => {} };
  }
}

export function registerOutputMuteWindow(
  contents: OutputMuteWebContents,
  reconciler: OutputMuteReconciler,
): void {
  const windowId = contents.id;
  onWebContentsDocumentEnd(contents, () => {
    void reconciler.syncWindowLeases(windowId, []);
  });
}

function readLeaseIds(args: Record<string, unknown> | undefined): string[] {
  const leaseIds = args?.leaseIds;
  if (!Array.isArray(leaseIds) || !leaseIds.every((id) => typeof id === "string")) {
    throw new Error("leaseIds must be a list of strings");
  }
  return leaseIds;
}

export function createOutputMuteCommandHandlers({
  reconciler,
}: {
  reconciler: OutputMuteReconciler;
}): Record<"sync_output_mute_leases", DesktopCommandHandler> {
  return {
    sync_output_mute_leases: (args, context) => {
      if (context?.senderWebContentsId === undefined) {
        return;
      }
      return reconciler.syncWindowLeases(context.senderWebContentsId, readLeaseIds(args));
    },
  };
}
