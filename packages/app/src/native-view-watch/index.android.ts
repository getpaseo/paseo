import type { FabricUIManager } from "./internal/watch";

const renderer = globalThis as { nativeFabricUIManager?: FabricUIManager };

/**
 * Development builds log an error for every view that would crash with view preallocation on. See
 * "Views that come and go" in docs/android.md.
 *
 * The renderer keeps the manager's functions when its module loads, so the stand-in is only in
 * place while that happens. Everything else, native code included, needs the real one.
 */
function watchRenderer(manager: FabricUIManager): void {
  const { watchNativeViews } = require("./internal/watch") as typeof import("./internal/watch");
  const { ownerNames } = require("./internal/owners") as typeof import("./internal/owners");
  renderer.nativeFabricUIManager = watchNativeViews(
    manager,
    ({ fiber, reasons, ageMs }) => {
      console.error(
        `A View got an Android view from ${reasons.join(", ")} and gave it up ${Math.round(ageMs)} ms later. ` +
          `Written by ${ownerNames(fiber).join(" < ") || "an unknown component"}. ` +
          `See "Views that come and go" in docs/android.md.`,
      );
    },
    () => performance.now(),
  );
  try {
    // `react-native` loads its renderer the first time something like this is read.
    void (require("react-native") as typeof import("react-native")).findNodeHandle;
  } finally {
    renderer.nativeFabricUIManager = manager;
  }
}

if (__DEV__ && renderer.nativeFabricUIManager) {
  watchRenderer(renderer.nativeFabricUIManager);
}
