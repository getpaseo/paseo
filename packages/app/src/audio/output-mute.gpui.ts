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
  let shouldMute = false;
  let leaseChanges = 0;
  let isApplying = false;

  async function setNativeMute(muted: boolean): Promise<void> {
    system ??= loadSystem();
    await (muted ? system.muteOutput() : system.restoreOutput());
    holdsNativeMute = muted;
  }

  /** Makes one native call at a time. After a failure, waits for the leases to change. */
  async function applyLatest(): Promise<void> {
    if (isApplying) return;
    isApplying = true;
    while (holdsNativeMute !== shouldMute) {
      const changesBefore = leaseChanges;
      const succeeded = await setNativeMute(shouldMute).then(
        () => true,
        () => false,
      );
      if (!succeeded && leaseChanges === changesBefore) break;
    }
    isApplying = false;
  }

  const acquire = createOutputMuteLeases((leaseIds) => {
    shouldMute = leaseIds.length > 0;
    leaseChanges += 1;
    void applyLatest();
  });

  return { isSupported: true, acquire };
}

export const outputMute: OutputMute = createGpuiOutputMute();
