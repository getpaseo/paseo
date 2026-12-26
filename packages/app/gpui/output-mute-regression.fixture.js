/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import { AppRegistry } from "react-native";
import { outputMute } from "../src/audio/output-mute";
import { loadGpuiSystemOutputMuteModule } from "../src/audio/output-mute.gpui";

AppRegistry.registerComponent("Paseo", () => () => null);

// Exercises the production GPUI loader directly (without the best-effort catch wrapper) so a
// missing package, bad require path, or broken autolink registration fails loudly here.
async function run() {
  if (!outputMute.isSupported) {
    throw new Error("expected GPUI outputMute.isSupported to be true");
  }
  console.log("OUTPUT_MUTE_REGRESSION_PASS supported true");

  const system = loadGpuiSystemOutputMuteModule();
  await system.muteOutput();
  await system.restoreOutput();
  console.log("OUTPUT_MUTE_REGRESSION_PASS loader ok");

  console.log("OUTPUT_MUTE_REGRESSION_COMPLETE");
}

setTimeout(() => {
  run().catch((error) => console.error(`OUTPUT_MUTE_REGRESSION_FAIL ${error?.message ?? error}`));
}, 0);
