import { loginShellEnv } from "../../login-shell-env.js";
import type { DesktopCommandHandler } from "../../settings/desktop-settings-commands.js";
import {
  onWebContentsDocumentEnd,
  type DocumentLifetimeWebContents,
} from "../../window/document-lifetime.js";
import {
  createSystemOutputMutePlatform,
  type OutputMuteLogger,
  type OutputMutePlatform,
  type OutputMuteRestore,
} from "./adapters.js";

export type { OutputMuteLogger, OutputMutePlatform, OutputMuteRestore };

export interface OutputMuteController {
  setWindowDesired(windowId: number, muted: boolean): Promise<void>;
  restoreAll(): Promise<void>;
}

export interface OutputMuteWebContents extends DocumentLifetimeWebContents {
  readonly id: number;
}

function defaultInfo(): void {}

function defaultWarn(message: string, details?: unknown): void {
  console.warn(message, details);
}

export function createOutputMuteController({
  platform,
  info = defaultInfo,
  warn = defaultWarn,
}: {
  platform: OutputMutePlatform;
  info?: OutputMuteLogger;
  warn?: OutputMuteLogger;
}): OutputMuteController {
  const windowsWantingMute = new Set<number>();
  let activeRestore: OutputMuteRestore | null = null;
  let appliedMuted = false;
  let pendingConverge: Promise<void> | null = null;

  async function applyMute(): Promise<void> {
    const attemptedWindows = [...windowsWantingMute];
    try {
      activeRestore = await platform.muteIfUnmuted();
      appliedMuted = true;
      info("[output-mute] transition", {
        desiredMuted: true,
        action: "mute",
        outcome: activeRestore ? "muted" : "noop",
        windows: windowsWantingMute.size,
      });
    } catch (error) {
      activeRestore = null;
      // Evict windows present during the failed mute so none remain stranded blocking others.
      for (const id of attemptedWindows) {
        windowsWantingMute.delete(id);
      }
      warn("[output-mute] transition", {
        desiredMuted: true,
        action: "mute",
        outcome: "error",
        windows: windowsWantingMute.size,
        error,
      });
    }
  }

  async function applyRestore(): Promise<void> {
    const restore = activeRestore;
    activeRestore = null;
    appliedMuted = false;
    if (!restore) {
      info("[output-mute] transition", {
        desiredMuted: false,
        action: "restore",
        outcome: "noop",
        windows: windowsWantingMute.size,
      });
      return;
    }
    try {
      await restore();
      info("[output-mute] transition", {
        desiredMuted: false,
        action: "restore",
        outcome: "restored",
        windows: windowsWantingMute.size,
      });
    } catch (error) {
      warn("[output-mute] transition", {
        desiredMuted: false,
        action: "restore",
        outcome: "error",
        windows: windowsWantingMute.size,
        error,
      });
    }
  }

  async function converge(): Promise<void> {
    try {
      // Wait one microtask so rapid same-turn start->stop transitions coalesce to zero OS calls.
      await Promise.resolve();

      while (windowsWantingMute.size > 0 !== appliedMuted) {
        if (windowsWantingMute.size > 0) {
          await applyMute();
        } else {
          await applyRestore();
        }
      }
    } finally {
      // Clear synchronously before resolving so a caller waking on this promise starts a fresh loop.
      pendingConverge = null;
    }
  }

  function scheduleConverge(): Promise<void> {
    pendingConverge ??= converge();
    return pendingConverge;
  }

  return {
    setWindowDesired(windowId, muted) {
      if (muted) {
        windowsWantingMute.add(windowId);
      } else {
        windowsWantingMute.delete(windowId);
      }
      return scheduleConverge();
    },
    restoreAll() {
      windowsWantingMute.clear();
      return scheduleConverge();
    },
  };
}

export function createSystemOutputMuteController({
  platform,
  info = defaultInfo,
  warn = defaultWarn,
}: {
  platform: NodeJS.Platform;
  info?: OutputMuteLogger;
  warn?: OutputMuteLogger;
}): OutputMuteController {
  const system = createSystemOutputMutePlatform({ platform, warn });
  return createOutputMuteController({
    platform: {
      async muteIfUnmuted() {
        await loginShellEnv.whenReady();
        return system.muteIfUnmuted();
      },
    },
    info,
    warn,
  });
}

export function registerOutputMuteWindow(
  contents: OutputMuteWebContents,
  controller: OutputMuteController,
): void {
  onWebContentsDocumentEnd(contents, () => {
    void controller.setWindowDesired(contents.id, false);
  });
}

export function createOutputMuteCommandHandlers({
  controller,
}: {
  controller: OutputMuteController;
}): Record<string, DesktopCommandHandler> {
  return {
    set_output_mute_desired: (args, context) => {
      if (context?.senderWebContentsId === undefined) {
        return;
      }
      if (typeof args?.muted !== "boolean") {
        return;
      }
      return controller.setWindowDesired(context.senderWebContentsId, args.muted);
    },
  };
}
