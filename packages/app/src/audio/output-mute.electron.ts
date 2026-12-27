import { getDesktopHost } from "@/desktop/host";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import { createOutputMuteLeases } from "./output-mute-leases";
import type { OutputMute } from "./output-mute.types";

export type { OutputMute, OutputMuteLease } from "./output-mute.types";

export function isElectronOutputMuteSupported(platform: string | undefined): boolean {
  const normalized = platform?.toLowerCase();
  return normalized === "darwin" || normalized === "linux";
}

export function createElectronOutputMute(deps: {
  getPlatform: () => string | undefined;
  /**
   * Replaces the leases the main process holds for this window. The main process orders, retries
   * and logs the muting itself.
   */
  syncLeases: (leaseIds: string[]) => Promise<unknown>;
}): OutputMute {
  const acquire = createOutputMuteLeases((leaseIds) => {
    // Every sync carries the whole set, so the next one makes up for one that was lost.
    deps.syncLeases(leaseIds).catch(() => {});
  });

  return {
    get isSupported() {
      return isElectronOutputMuteSupported(deps.getPlatform());
    },
    acquire() {
      return isElectronOutputMuteSupported(deps.getPlatform()) ? acquire() : { release() {} };
    },
  };
}

export const outputMute: OutputMute = createElectronOutputMute({
  getPlatform: () => getDesktopHost()?.platform,
  syncLeases: (leaseIds) => invokeDesktopCommand("sync_output_mute_leases", { leaseIds }),
});
