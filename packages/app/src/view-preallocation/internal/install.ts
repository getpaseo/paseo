import { createPlainViewsUnqueued, type FabricUIManager } from "./plain-views";

/**
 * Loads the renderer with a `createNode` that keeps plain views out of the preallocation queue.
 *
 * The renderer keeps the manager's functions when its module loads, so the stand-in is only in
 * place while that happens. Everything else, native code included, needs the real one.
 */
export function installPlainViewCreation(
  scope: { nativeFabricUIManager?: FabricUIManager },
  loadRenderer: () => void,
): void {
  const manager = scope.nativeFabricUIManager;
  if (!manager) {
    throw new Error("view-preallocation: React Native has no nativeFabricUIManager to install on");
  }
  const createNode = createPlainViewsUnqueued(manager);
  let taken = false;
  scope.nativeFabricUIManager = Object.create(manager, {
    createNode: {
      get() {
        taken = true;
        return createNode;
      },
    },
  }) as FabricUIManager;
  try {
    loadRenderer();
  } finally {
    scope.nativeFabricUIManager = manager;
  }
  if (!taken) {
    throw new Error(
      "view-preallocation: the renderer did not take createNode, so plain views are not protected",
    );
  }
}
