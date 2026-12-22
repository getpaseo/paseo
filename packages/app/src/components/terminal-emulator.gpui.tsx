import { subscribeHardwareKeyboardClaimedShortcuts } from "@/keyboard";
import { createGpuiTerminalEmulator } from "@/terminal/gpui-emulator";
// The package is not an npm workspace; the GPUI host autolinks it by path.
import {
  GhosttyTerminalView,
  GhosttyTerminalViewCommands,
  NativeGhosttyTerminal,
  toExactArrayBuffer,
} from "../../../paseo-ghostty-terminal/src";

export default createGpuiTerminalEmulator({
  native: NativeGhosttyTerminal,
  Surface: GhosttyTerminalView,
  commands: GhosttyTerminalViewCommands,
  toExactArrayBuffer,
  subscribeAppShortcuts: subscribeHardwareKeyboardClaimedShortcuts,
});
