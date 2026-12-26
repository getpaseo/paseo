import type { DesktopCommandHandler } from "../../settings/desktop-settings-commands.js";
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

export interface OutputMuteWebContents {
  readonly id: number;
  on(
    event: "did-start-navigation",
    listener: (event: unknown, url: string, isSameDocument: boolean, isMainFrame: boolean) => void,
  ): unknown;
  on(event: "render-process-gone", listener: (event: unknown, details: unknown) => void): unknown;
  once(event: "destroyed", listener: () => void): unknown;
}

export function createOutputMuteController({
  adapter,
}: {
  adapter: OutputMuteAdapter;
}): OutputMuteController {
  const activeClaimIds = new Set<number>();
  let didPaseoMute = false;
  let queue: Promise<void> = Promise.resolve();

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  }

  return {
    mute(claimId) {
      return enqueue(async () => {
        if (activeClaimIds.has(claimId)) {
          return;
        }
        const hadActiveClaims = activeClaimIds.size > 0;
        activeClaimIds.add(claimId);

        if (hadActiveClaims) {
          // Another window already holds the mute claim; never re-mute if the user unmuted.
          return;
        }

        const state = await adapter.readMuted();
        if (state.status !== "unmuted") {
          didPaseoMute = false;
          return;
        }

        didPaseoMute = await adapter.setMuted(true);
      });
    },
    restore(claimId) {
      return enqueue(async () => {
        if (!activeClaimIds.has(claimId)) {
          return;
        }
        activeClaimIds.delete(claimId);
        if (activeClaimIds.size > 0 || !didPaseoMute) {
          return;
        }
        didPaseoMute = false;
        await adapter.setMuted(false);
      });
    },
    restoreAll() {
      return enqueue(async () => {
        activeClaimIds.clear();
        if (!didPaseoMute) {
          return;
        }
        didPaseoMute = false;
        await adapter.setMuted(false);
      });
    },
  };
}

export function registerOutputMuteWindow(
  contents: OutputMuteWebContents,
  controller: OutputMuteController,
): void {
  const release = () => {
    void controller.restore(contents.id);
  };
  contents.on("did-start-navigation", (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) {
      release();
    }
  });
  contents.on("render-process-gone", release);
  contents.once("destroyed", release);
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
