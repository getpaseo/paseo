import { AppRegistry } from "react-native";

// Runs for as long as voice mode is on (the native module ends it), so that timers such as the reconnect keep firing
// with the screen off.
AppRegistry.registerHeadlessTask("PaseoVoiceCall", () => () => new Promise<void>(() => {}));

export { startVoiceCall, stopVoiceCall } from "@getpaseo/expo-two-way-audio";
