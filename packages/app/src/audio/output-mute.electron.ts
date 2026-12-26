import { getDesktopHost } from "@/desktop/host";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import type { OutputMute } from "./output-mute.types";

export type { OutputMute } from "./output-mute.types";

type OutputMuteCommand = "mute_output" | "restore_output";

export function isElectronOutputMuteSupported(platform: string | undefined): boolean {
  const normalized = platform?.toLowerCase();
  return normalized === "darwin" || normalized === "linux";
}

export function createElectronOutputMute(deps: {
  getPlatform: () => string | undefined;
  invoke: (command: OutputMuteCommand) => Promise<unknown>;
}): OutputMute {
  async function send(command: OutputMuteCommand): Promise<void> {
    if (!isElectronOutputMuteSupported(deps.getPlatform())) {
      return;
    }
    try {
      await deps.invoke(command);
    } catch {
      // Output mute is best-effort; never interrupt dictation when IPC is unavailable.
    }
  }

  return {
    get isSupported() {
      return isElectronOutputMuteSupported(deps.getPlatform());
    },
    mute: () => send("mute_output"),
    restore: () => send("restore_output"),
  };
}

export const outputMute: OutputMute = createElectronOutputMute({
  getPlatform: () => getDesktopHost()?.platform,
  invoke: (command) => invokeDesktopCommand(command),
});
