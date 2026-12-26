import NativeGridTerminalEmulator from "./terminal-emulator-native-grid.native";
import { requireInputModeReplay } from "./terminal-replay-gate";

export default requireInputModeReplay(NativeGridTerminalEmulator);
