import { nativeViewReasons, type NativeProps } from "./native-view-reasons";

/** The parts of React Native's `nativeFabricUIManager` that give a view its props. */
export interface FabricUIManager {
  createNode(
    tag: number,
    viewName: string,
    rootTag: number,
    props: NativeProps | null,
    fiber: object,
  ): object;
  cloneNodeWithNewProps(node: object, changes: NativeProps | null): object;
  cloneNodeWithNewChildren(node: object, children?: unknown): object;
  cloneNodeWithNewChildrenAndProps(node: object, ...rest: unknown[]): object;
}

export interface ShortLivedNativeView {
  tag: number;
  /** The props that gave it an Android view, all gone now. */
  reasons: string[];
  ageMs: number;
  /** React's fiber for the view. */
  fiber: object;
}

interface WatchedView {
  tag: number;
  bornAt: number;
  props: NativeProps;
  reasons: string[];
  fiber: object;
}

/**
 * In a release build the creation waits a few frames at most. Development builds take far longer to
 * get from a first render to the commit that corrects it: up to 920 ms seen on an app start.
 */
const CREATION_WINDOW_MS = 1000;

/**
 * Reports every plain view that is created with an Android view behind it and gives that up right
 * away. See "Views that come and go" in docs/android.md for why that crashes and what to do.
 *
 * Returns a stand-in for `manager` to give to the renderer.
 */
export function watchNativeViews<Manager extends FabricUIManager>(
  manager: Manager,
  report: (view: ShortLivedNativeView) => void,
  now: () => number,
): Manager {
  // Every commit makes a new node, so a view is followed from node to node while it is young.
  const youngViews = new WeakMap<object, WatchedView>();

  function follow(from: object, to: object, changes: NativeProps | null): object {
    const view = youngViews.get(from);
    if (!view) return to;
    const ageMs = now() - view.bornAt;
    if (ageMs > CREATION_WINDOW_MS) return to;
    const props = changes ? { ...view.props, ...changes } : view.props;
    if (changes && nativeViewReasons(props).length === 0) {
      report({ tag: view.tag, reasons: view.reasons, ageMs, fiber: view.fiber });
      return to;
    }
    youngViews.set(to, { ...view, props });
    return to;
  }

  const watched: FabricUIManager = {
    createNode(tag, viewName, rootTag, props, fiber) {
      const node = manager.createNode(tag, viewName, rootTag, props, fiber);
      const reasons = viewName === "RCTView" && props ? nativeViewReasons(props) : [];
      if (props && reasons.length > 0) {
        youngViews.set(node, { tag, bornAt: now(), props, reasons, fiber });
      }
      return node;
    },
    cloneNodeWithNewProps: (node, changes) =>
      follow(node, manager.cloneNodeWithNewProps(node, changes), changes),
    cloneNodeWithNewChildren: (node, ...rest) =>
      follow(node, manager.cloneNodeWithNewChildren(node, ...rest), null),
    // The renderer passes the changes last, after the children when it has them.
    cloneNodeWithNewChildrenAndProps: (node, ...rest) =>
      follow(
        node,
        manager.cloneNodeWithNewChildrenAndProps(node, ...rest),
        rest.at(-1) as NativeProps | null,
      ),
  };
  return Object.assign(Object.create(manager) as Manager, watched);
}
