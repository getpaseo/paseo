import type { DesktopCommandHandler } from "../../settings/desktop-settings-commands.js";
import {
  onWebContentsDocumentEnd,
  type DocumentLifetimeWebContents,
} from "../../window/document-lifetime.js";
import {
  createSystemOutputMutePlatform,
  resolveWindowsOutputMuteHelperPath,
  type OutputMuteLogger,
  type OutputMutePlatform,
  type OutputMuteRestore,
} from "./adapters.js";

export { resolveWindowsOutputMuteHelperPath };
export type { OutputMuteLogger, OutputMutePlatform, OutputMuteRestore };

export interface OutputMuteController {
  mute(windowId: number): Promise<void>;
  restore(windowId: number): Promise<void>;
  restoreAll(): Promise<void>;
}

export interface OutputMuteWebContents extends DocumentLifetimeWebContents {
  readonly id: number;
}

function defaultWarn(message: string, details?: unknown): void {
  console.warn(message, details);
}

export function createOutputMuteController({
  platform,
  warn = defaultWarn,
}: {
  platform: OutputMutePlatform;
  warn?: OutputMuteLogger;
}): OutputMuteController {
  const activeWindows = new Set<number>();
  let activeRestore: OutputMuteRestore | null = null;
  let queue: Promise<void> = Promise.resolve();

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  }

  async function runActiveRestore(): Promise<void> {
    const restore = activeRestore;
    activeRestore = null;
    if (!restore) {
      return;
    }
    try {
      await restore();
    } catch (error) {
      // Single-layer error reporting: callers await restore() / restoreAll() cleanly.
      warn("[output-mute] failed to restore audio output", error);
    }
  }

  return {
    mute(windowId) {
      return enqueue(async () => {
        if (activeWindows.has(windowId)) {
          return;
        }
        const hadActiveWindows = activeWindows.size > 0;
        activeWindows.add(windowId);
        if (hadActiveWindows) {
          // Another window already holds the mute claim; never re-mute if the user unmuted.
          return;
        }
        try {
          activeRestore = await platform.muteIfUnmuted();
        } catch (error) {
          activeRestore = null;
          warn("[output-mute] failed to mute audio output", error);
        }
      });
    },
    restore(windowId) {
      return enqueue(async () => {
        if (!activeWindows.delete(windowId)) {
          return;
        }
        if (activeWindows.size > 0) {
          return;
        }
        await runActiveRestore();
      });
    },
    restoreAll() {
      return enqueue(async () => {
        activeWindows.clear();
        await runActiveRestore();
      });
    },
  };
}

export function createSystemOutputMuteController({
  platform,
  windowsHelperPath,
  warn = defaultWarn,
}: {
  platform: NodeJS.Platform;
  windowsHelperPath?: string | null;
  warn?: OutputMuteLogger;
}): OutputMuteController {
  return createOutputMuteController({
    platform: createSystemOutputMutePlatform({ platform, windowsHelperPath, warn }),
    warn,
  });
}

export function registerOutputMuteWindow(
  contents: OutputMuteWebContents,
  controller: OutputMuteController,
): void {
  onWebContentsDocumentEnd(contents, () => {
    void controller.restore(contents.id);
  });
}

export function createOutputMuteCommandHandlers({
  controller,
}: {
  controller: OutputMuteController;
}): Record<string, DesktopCommandHandler> {
  return {
    mute_output: (_args, context) => {
      if (context?.senderWebContentsId === undefined) {
        return;
      }
      return controller.mute(context.senderWebContentsId);
    },
    restore_output: (_args, context) => {
      if (context?.senderWebContentsId === undefined) {
        return;
      }
      return controller.restore(context.senderWebContentsId);
    },
  };
}
