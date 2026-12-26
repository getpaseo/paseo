import { getDesktopHost } from "@/desktop/host";
import { invokeDesktopCommand } from "@/desktop/electron/invoke";
import type { OutputMute } from "./output-mute.types";

export type { OutputMute } from "./output-mute.types";

type OutputMuteCommand = "mute_output" | "restore_output";

export function isElectronOutputMuteSupported(platform: string | undefined): boolean {
  const normalized = platform?.toLowerCase();
  return normalized === "darwin" || normalized === "linux" || normalized === "win32";
}

export function createElectronOutputMute(deps: {
  getPlatform: () => string | undefined;
  invoke: (command: OutputMuteCommand) => Promise<unknown>;
}): OutputMute {
  let activeClaims = 0;

  async function send(command: OutputMuteCommand): Promise<void> {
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
    async mute() {
      if (!isElectronOutputMuteSupported(deps.getPlatform())) {
        return;
      }
      activeClaims += 1;
      if (activeClaims === 1) {
        await send("mute_output");
      }
    },
    async restore() {
      if (!isElectronOutputMuteSupported(deps.getPlatform())) {
        return;
      }
      if (activeClaims === 0) {
        return;
      }
      activeClaims -= 1;
      if (activeClaims === 0) {
        await send("restore_output");
      }
    },
  };
}

export const outputMute: OutputMute = createElectronOutputMute({
  getPlatform: () => getDesktopHost()?.platform,
  invoke: (command) => invokeDesktopCommand(command),
});
