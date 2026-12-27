import { createDesiredOutputMute } from "./output-mute-desired";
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
  options?: { releaseTimeoutMs?: number },
): OutputMute {
  let systemModule: GpuiSystemOutputMuteModule | null = null;

  function getSystemModule(): GpuiSystemOutputMuteModule {
    systemModule ??= loadSystem();
    return systemModule;
  }

  return createDesiredOutputMute({
    isSupported: () => true,
    apply: async (desiredMuted) => {
      const system = getSystemModule();
      if (desiredMuted) {
        await system.muteOutput();
      } else {
        await system.restoreOutput();
      }
    },
    releaseTimeoutMs: options?.releaseTimeoutMs,
  });
}

export const outputMute: OutputMute = createGpuiOutputMute();
