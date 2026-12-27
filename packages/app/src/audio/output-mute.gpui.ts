import { createOutputMuteLeases } from "./output-mute-leases";
import type { OutputMute } from "./output-mute.types";

export type { OutputMute, OutputMuteLease } from "./output-mute.types";

/** The output mute surface of `@react-native-gpui/system`. */
export interface GpuiSystemOutputMuteModule {
  muteOutput(): Promise<void>;
  restoreOutput(): Promise<void>;
}

export function loadGpuiSystemOutputMuteModule(): GpuiSystemOutputMuteModule {
  // Only the GPUI Metro build installs `@react-native-gpui/system` (in `packages/app/gpui`),
  // so it is required lazily here rather than statically imported.
  const mod = require("@react-native-gpui/system") as Partial<GpuiSystemOutputMuteModule>;
  if (typeof mod.muteOutput !== "function" || typeof mod.restoreOutput !== "function") {
    throw new Error("@react-native-gpui/system does not export muteOutput and restoreOutput");
  }
  return {
    muteOutput: mod.muteOutput,
    restoreOutput: mod.restoreOutput,
  };
}

export function createGpuiOutputMute(
  loadSystem: () => GpuiSystemOutputMuteModule = loadGpuiSystemOutputMuteModule,
): OutputMute {
  let system: GpuiSystemOutputMuteModule | null = null;
  // The native module counts its claims, so this holds at most one however many leases exist.
  let holdsNativeMute = false;

  const acquire = createOutputMuteLeases(async (leaseIds) => {
    const shouldMute = leaseIds.length > 0;
    if (shouldMute === holdsNativeMute) return;
    system ??= loadSystem();
    if (shouldMute) {
      await system.muteOutput();
    } else {
      await system.restoreOutput();
    }
    holdsNativeMute = shouldMute;
  });

  return { isSupported: true, acquire };
}

export const outputMute: OutputMute = createGpuiOutputMute();
