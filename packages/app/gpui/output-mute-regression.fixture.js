/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import { muteOutput, restoreOutput } from "@react-native-gpui/system";
import { AppRegistry } from "react-native";
import { outputMute } from "../src/audio/output-mute";

AppRegistry.registerComponent("Paseo", () => () => null);

// Exercises the real `@react-native-gpui/system` TurboModule both directly and through Paseo's
// `.gpui.ts` output-mute seam so an autolink regression or export mismatch fails here.
async function run() {
  if (!outputMute.isSupported) {
    throw new Error("expected GPUI outputMute.isSupported to be true");
  }
  console.log("OUTPUT_MUTE_REGRESSION_PASS supported true");

  await muteOutput();
  await restoreOutput();
  console.log("OUTPUT_MUTE_REGRESSION_PASS native ok");

  await outputMute.mute();
  await outputMute.restore();
  console.log("OUTPUT_MUTE_REGRESSION_PASS seam ok");

  console.log("OUTPUT_MUTE_REGRESSION_COMPLETE");
}

setTimeout(() => {
  run().catch((error) => console.error(`OUTPUT_MUTE_REGRESSION_FAIL ${error?.message ?? error}`));
}, 0);
