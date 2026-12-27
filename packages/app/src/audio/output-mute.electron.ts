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
  /** Replaces the leases the main process holds for this window. */
  syncLeases: (leaseIds: string[]) => Promise<unknown>;
}): OutputMute {
  const acquire = createOutputMuteLeases(async (leaseIds) => {
    await deps.syncLeases(leaseIds);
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
