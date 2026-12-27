import { getDesktopHost } from "@/desktop/host";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import { createDesiredOutputMute } from "./output-mute-desired";
import type { OutputMute } from "./output-mute.types";

export type { OutputMute, OutputMuteLease } from "./output-mute.types";

export function isElectronOutputMuteSupported(platform: string | undefined): boolean {
  const normalized = platform?.toLowerCase();
  return normalized === "darwin" || normalized === "linux";
}

export function createElectronOutputMute(deps: {
  getPlatform: () => string | undefined;
  invoke: (command: "set_output_mute_desired", args: { muted: boolean }) => Promise<unknown>;
  releaseTimeoutMs?: number;
}): OutputMute {
  return createDesiredOutputMute({
    isSupported: () => isElectronOutputMuteSupported(deps.getPlatform()),
    apply: async (muted) => {
      await deps.invoke("set_output_mute_desired", { muted });
    },
    releaseTimeoutMs: deps.releaseTimeoutMs,
  });
}

export const outputMute: OutputMute = createElectronOutputMute({
  getPlatform: () => getDesktopHost()?.platform,
  invoke: (command, args) => invokeDesktopCommand(command, args),
});
