/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import { getPermission } from "@react-native-gpui/audio-capture";
import { AppRegistry } from "react-native";
import { createAudioEngine } from "../src/audio/audio-engine.gpui";

AppRegistry.registerComponent("Paseo", () => () => null);

// The module must be registered in the real binary, and Paseo's dictation engine must drive it.
// The test host may have no microphone, so opening the device either succeeds or fails with one
// of the module's error codes, which the engine maps to an AudioCaptureStartError.
async function run() {
  const permission = await getPermission();
  if (!["granted", "denied", "undetermined"].includes(permission)) {
    throw new Error(`unexpected permission ${permission}`);
  }
  console.log(`AUDIO_CAPTURE_REGRESSION_PASS permission ${permission}`);

  const engine = createAudioEngine(
    { onCaptureData() {}, onVolumeLevel() {} },
    { captureMode: "dictation" },
  );
  try {
    await engine.startCapture();
    console.log("AUDIO_CAPTURE_REGRESSION_PASS capture started");
    await engine.stopCapture();
  } catch (error) {
    if (error?.name !== "AudioCaptureStartError") throw error;
    console.log(`AUDIO_CAPTURE_REGRESSION_PASS capture refused ${error.reason}`);
  } finally {
    await engine.destroy();
  }
  console.log("AUDIO_CAPTURE_REGRESSION_COMPLETE");
}
setTimeout(() => {
  run().catch((error) => console.error(`AUDIO_CAPTURE_REGRESSION_FAIL ${error.message}`));
}, 0);
