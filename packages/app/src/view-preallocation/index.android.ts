import type { FabricUIManager } from "./internal/plain-views";
import { installPlainViewCreation } from "./internal/install";

/**
 * Works around facebook/react-native#60019: a preallocated plain view that loses its Android view
 * before the queue drains crashes the app later. Delete this directory when React Native ships it.
 */
installPlainViewCreation(globalThis as { nativeFabricUIManager?: FabricUIManager }, () => {
  // `react-native` loads its renderer the first time something like this is read.
  void (require("react-native") as typeof import("react-native")).findNodeHandle;
});
