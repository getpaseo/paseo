import type { OutputMute } from "./output-mute.types";

export type { OutputMute } from "./output-mute.types";

/** The output mute surface of `@react-native-gpui/system`. */
export interface GpuiSystemOutputMuteModule {
  muteOutput(): Promise<void>;
  restoreOutput(): Promise<void>;
}

function loadDefaultSystemModule(): GpuiSystemOutputMuteModule {
  // Only the GPUI Metro build installs `@react-native-gpui/system` (in `packages/app/gpui`),
  // so it is required lazily here rather than statically imported.
  const mod = require("@react-native-gpui/system") as
    | GpuiSystemOutputMuteModule
    | { default: GpuiSystemOutputMuteModule };
  return "muteOutput" in mod ? mod : mod.default;
}

export function createGpuiOutputMute(
  loadSystem: () => GpuiSystemOutputMuteModule = loadDefaultSystemModule,
): OutputMute {
  let systemModule: GpuiSystemOutputMuteModule | null = null;

  function getSystemModule(): GpuiSystemOutputMuteModule {
    systemModule ??= loadSystem();
    return systemModule;
  }

  async function run(action: (system: GpuiSystemOutputMuteModule) => Promise<void>): Promise<void> {
    try {
      await action(getSystemModule());
    } catch {
      // Output mute is best-effort; never interrupt dictation when the native module fails.
    }
  }

  return {
    isSupported: true,
    mute() {
      return run((system) => system.muteOutput());
    },
    restore() {
      return run((system) => system.restoreOutput());
    },
  };
}

export const outputMute: OutputMute = createGpuiOutputMute();
