import { resolveTerminalRendererSelection } from "../terminal/native-renderer/terminal-renderer-capability";
import NativeGridTerminalEmulator from "./terminal-emulator-native-grid.native";
import type { TerminalEmulatorProps } from "./terminal-emulator-contract";
import { TerminalUpdateHost } from "./terminal-update-host";

export default function TerminalEmulator(props: TerminalEmulatorProps) {
  const rendererSelection = resolveTerminalRendererSelection({
    supportsTerminalInputModeReplay: props.supportsTerminalInputModeReplay,
  });

  if (rendererSelection === "update-host") {
    return <TerminalUpdateHost {...props} />;
  }

  return <NativeGridTerminalEmulator {...props} />;
}
