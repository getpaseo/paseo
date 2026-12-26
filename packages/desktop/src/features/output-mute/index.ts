import type { DesktopCommandHandler } from "../../settings/desktop-settings-commands.js";
import {
  onWebContentsDocumentEnd,
  type DocumentLifetimeWebContents,
} from "../../window/document-lifetime.js";
import {
  createSystemOutputMutePlatform,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type OutputMutePlatform,
  type OutputMuteRestore,
} from "./adapters.js";

export {
  createSystemOutputMutePlatform,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type OutputMutePlatform,
  type OutputMuteRestore,
};

export interface OutputMuteController {
  mute(windowId: number): Promise<void>;
  restore(windowId: number): Promise<void>;
  restoreAll(): Promise<void>;
}

export interface OutputMuteWebContents extends DocumentLifetimeWebContents {
  readonly id: number;
}

export function createOutputMuteController({
  platform,
}: {
  platform: OutputMutePlatform;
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
    } catch {
      // Best-effort restore: never poison the queue or block quit or later recordings.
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
        } catch {
          activeRestore = null;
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
