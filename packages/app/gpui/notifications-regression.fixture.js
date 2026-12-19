import { AppRegistry } from "react-native";
import { getInitialEvent, getPermission, onEvent, show } from "@react-native-gpui/notifications";

AppRegistry.registerComponent("Paseo", () => () => null);

// Exercises the real native module through the same calls the app's GPUI seams make.
async function run() {
  const permission = await getPermission();
  if (!["granted", "denied", "notDetermined"].includes(permission)) {
    throw new Error(`unexpected permission ${String(permission)}`);
  }
  console.log(`NOTIFICATIONS_REGRESSION_PERMISSION ${permission}`);

  const subscription = onEvent(() => {});
  const initial = await getInitialEvent();
  if (initial !== null) throw new Error("a fresh launch has no tap to hand over");
  console.log("NOTIFICATIONS_REGRESSION_LISTENING");

  const id = await show({
    title: "Paseo notification smoke test",
    body: "Posted from the native fixture",
    data: { payload: JSON.stringify({ serverId: "host", agentId: "agent" }) },
  });
  if (typeof id !== "string" || id.length === 0) throw new Error("show did not return an id");
  console.log("NOTIFICATIONS_REGRESSION_SHOWN");

  subscription.remove();
  console.log("NOTIFICATIONS_REGRESSION_COMPLETE");
}
setTimeout(() => {
  run().catch((error) => console.error(`NOTIFICATIONS_REGRESSION_FAIL ${error.message}`));
}, 0);
