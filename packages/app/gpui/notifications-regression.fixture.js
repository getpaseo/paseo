import { AppRegistry } from "react-native";
import { gpuiNotifications } from "../src/gpui-notifications/native";

AppRegistry.registerComponent("Paseo", () => () => null);

// Drives the real native module through the binding the app's GPUI seams use, so a package
// upgrade that changes its exports or behavior fails here.
async function run() {
  const granted = await gpuiNotifications.ensurePermission();
  console.log(`NOTIFICATIONS_REGRESSION_PERMISSION ${granted}`);

  const source = gpuiNotifications.createOpenSource();
  const unsubscribe = source.subscribe(() => {});
  if ((await source.takeLaunchTap()) !== null) {
    throw new Error("a fresh launch has no tap to hand over");
  }
  console.log("NOTIFICATIONS_REGRESSION_LISTENING");

  const sent = await gpuiNotifications.sendNotification({
    title: "Paseo notification smoke test",
    body: "Posted from the native fixture",
    data: { serverId: "host", agentId: "agent" },
  });
  console.log(`NOTIFICATIONS_REGRESSION_SENT ${sent}`);

  unsubscribe();
  console.log("NOTIFICATIONS_REGRESSION_COMPLETE");
}
setTimeout(() => {
  run().catch((error) => console.error(`NOTIFICATIONS_REGRESSION_FAIL ${error.message}`));
}, 0);
