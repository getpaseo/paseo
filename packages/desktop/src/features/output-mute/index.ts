import type { DesktopCommandHandler } from "../../settings/desktop-settings-commands.js";
import {
  onWebContentsDocumentEnd,
  type DocumentLifetimeWebContents,
} from "../../window/document-lifetime.js";
import {
  createSystemOutputMuteAdapter,
  type CommandResult,
  type CommandRunner,
  type OutputMuteAdapter,
  type OutputMuteBackend,
  type OutputMuteReadResult,
  type OutputMuteTarget,
} from "./adapters.js";

export {
  createSystemOutputMuteAdapter,
  type CommandResult,
  type CommandRunner,
  type OutputMuteAdapter,
  type OutputMuteBackend,
  type OutputMuteReadResult,
  type OutputMuteTarget,
};

const DEFAULT_CLAIM_ID = "default";

export interface OutputMuteController {
  mute(windowId: number, claimId?: string): Promise<void>;
  restore(windowId: number, claimId?: string): Promise<void>;
  releaseWindow(windowId: number): Promise<void>;
  restoreAll(): Promise<void>;
}

export interface OutputMuteWebContents extends DocumentLifetimeWebContents {
  readonly id: number;
}

function targetKey(target: OutputMuteTarget): string {
  return `${target.backend}:${target.deviceId}`;
}

function readClaimId(args?: Record<string, unknown>): string | undefined {
  if (!args || typeof args.claimId !== "string") {
    return undefined;
  }
  const trimmed = args.claimId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createOutputMuteController({
  adapter,
}: {
  adapter: OutputMuteAdapter;
}): OutputMuteController {
  const claimsByWindow = new Map<number, Set<string>>();
  let activeMutedTarget: OutputMuteTarget | null = null;
  const pendingRestores = new Map<string, OutputMuteTarget>();
  let queue: Promise<void> = Promise.resolve();

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  }

  function hasAnyActiveClaim(): boolean {
    return claimsByWindow.size > 0;
  }

  async function flushPendingRestores(): Promise<void> {
    for (const [key, target] of pendingRestores.entries()) {
      if (await adapter.setMuted(target, false)) {
        pendingRestores.delete(key);
      }
    }
  }

  async function releaseActiveMute(): Promise<void> {
    if (activeMutedTarget !== null) {
      pendingRestores.set(targetKey(activeMutedTarget), activeMutedTarget);
      activeMutedTarget = null;
    }
    await flushPendingRestores();
  }

  return {
    mute(windowId, claimId = DEFAULT_CLAIM_ID) {
      return enqueue(async () => {
        const hadActiveClaims = hasAnyActiveClaim();
        let windowClaims = claimsByWindow.get(windowId);
        if (!windowClaims) {
          windowClaims = new Set();
          claimsByWindow.set(windowId, windowClaims);
        }
        if (windowClaims.has(claimId)) {
          return;
        }
        windowClaims.add(claimId);

        if (hadActiveClaims) {
          // Another window or split pane already holds the mute claim; never re-mute if the user unmuted.
          return;
        }

        // Retry any previously failed restores without blocking muting of the current default output.
        await flushPendingRestores();

        const state = await adapter.readMuted();
        if (state.status !== "unmuted") {
          return;
        }

        if (await adapter.setMuted(state.target, true)) {
          activeMutedTarget = state.target;
          pendingRestores.delete(targetKey(state.target));
        }
      });
    },
    restore(windowId, claimId = DEFAULT_CLAIM_ID) {
      return enqueue(async () => {
        const windowClaims = claimsByWindow.get(windowId);
        if (!windowClaims || !windowClaims.has(claimId)) {
          return;
        }
        windowClaims.delete(claimId);
        if (windowClaims.size === 0) {
          claimsByWindow.delete(windowId);
        }
        if (hasAnyActiveClaim()) {
          return;
        }
        await releaseActiveMute();
      });
    },
    releaseWindow(windowId) {
      return enqueue(async () => {
        if (!claimsByWindow.delete(windowId)) {
          return;
        }
        if (hasAnyActiveClaim()) {
          return;
        }
        await releaseActiveMute();
      });
    },
    restoreAll() {
      return enqueue(async () => {
        claimsByWindow.clear();
        await releaseActiveMute();
      });
    },
  };
}

export function registerOutputMuteWindow(
  contents: OutputMuteWebContents,
  controller: OutputMuteController,
): void {
  onWebContentsDocumentEnd(contents, () => {
    void controller.releaseWindow(contents.id);
  });
}

export function createOutputMuteCommandHandlers({
  controller,
}: {
  controller: OutputMuteController;
}): Record<string, DesktopCommandHandler> {
  return {
    mute_output: (args, context) => {
      if (context?.senderWebContentsId === undefined) {
        return;
      }
      return controller.mute(context.senderWebContentsId, readClaimId(args));
    },
    restore_output: (args, context) => {
      if (context?.senderWebContentsId === undefined) {
        return;
      }
      return controller.restore(context.senderWebContentsId, readClaimId(args));
    },
  };
}
