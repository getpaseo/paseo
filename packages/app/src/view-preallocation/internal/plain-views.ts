type Props = Readonly<Record<string, unknown>>;

/**
 * The parts of React Native's `nativeFabricUIManager` used here, as declared in its
 * `Libraries/ReactNative/FabricUIManager.js`.
 */
export interface FabricUIManager {
  createNode(
    tag: number,
    viewName: string,
    rootTag: number,
    props: Props | null,
    fiber: object,
  ): object;
  cloneNodeWithNewProps(node: object, props: Props | null): object;
}

/** The only component React Native gives an Android view in some states and not in others. */
export const PLAIN_VIEW = "RCTView";

/**
 * React Native queues a view for preallocation when it is created with a reason to have an Android
 * view, and never when it is cloned. Creating a plain view without props and cloning it with them
 * gives the renderer the same view, never queued.
 */
export function createPlainViewsUnqueued(manager: FabricUIManager): FabricUIManager["createNode"] {
  const { createNode, cloneNodeWithNewProps } = manager;
  return (tag, viewName, rootTag, props, fiber) => {
    if (viewName !== PLAIN_VIEW || !props) {
      return createNode(tag, viewName, rootTag, props, fiber);
    }
    return cloneNodeWithNewProps(createNode(tag, viewName, rootTag, null, fiber), props);
  };
}
