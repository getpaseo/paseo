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
  type OutputMuteReadResult,
} from "./adapters.js";

export {
  createSystemOutputMuteAdapter,
  type CommandResult,
  type CommandRunner,
  type OutputMuteAdapter,
  type OutputMuteReadResult,
};

export interface OutputMuteController {
  mute(claimId: number): Promise<void>;
  restore(claimId: number): Promise<void>;
  restoreAll(): Promise<void>;
}

export interface OutputMuteWebContents extends DocumentLifetimeWebContents {
  readonly id: number;
}

export function createOutputMuteController({
  adapter,
}: {
  adapter: OutputMuteAdapter;
}): OutputMuteController {
  const activeClaimIds = new Set<number>();
  let mutedDeviceId: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  }

  async function releaseMutedDevice(): Promise<void> {
    if (mutedDeviceId === null) {
      return;
    }
    const restored = await adapter.setMuted(mutedDeviceId, false);
    if (restored) {
      mutedDeviceId = null;
    }
  }

  return {
    mute(claimId) {
      return enqueue(async () => {
        if (activeClaimIds.has(claimId)) {
          return;
        }
        const hadActiveClaims = activeClaimIds.size > 0;
        activeClaimIds.add(claimId);

        if (hadActiveClaims || mutedDeviceId !== null) {
          // Another window already holds the mute claim (or a prior restore has not succeeded yet);
          // never re-mute if the user unmuted mid-dictation, and keep ownership of the muted device.
          return;
        }

        const state = await adapter.readMuted();
        if (state.status !== "unmuted") {
          return;
        }

        if (await adapter.setMuted(state.deviceId, true)) {
          mutedDeviceId = state.deviceId;
        }
      });
    },
    restore(claimId) {
      return enqueue(async () => {
        if (!activeClaimIds.has(claimId)) {
          return;
        }
        activeClaimIds.delete(claimId);
        if (activeClaimIds.size > 0) {
          return;
        }
        await releaseMutedDevice();
      });
    },
    restoreAll() {
      return enqueue(async () => {
        activeClaimIds.clear();
        await releaseMutedDevice();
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
