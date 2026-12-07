import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";

/**
 * Workspace chrome mounted behind the `Restoring...` gate that has nothing to show until a layout
 * pass answers it. The gate stays up while any on-screen chrome holds it.
 */
export interface PostRestoreRevealHolds {
  hold: () => () => void;
  subscribe: (listener: () => void) => () => void;
  isHeld: () => boolean;
}

export function createPostRestoreRevealHolds(): PostRestoreRevealHolds {
  let count = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    hold: () => {
      count += 1;
      notify();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        count -= 1;
        notify();
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isHeld: () => count > 0,
  };
}

const PostRestoreRevealHoldsContext = createContext<PostRestoreRevealHolds | null>(null);

/** `holds` is null outside a post-restore handoff, so chrome mounting normally never holds. */
export function PostRestoreRevealHoldsProvider({
  holds,
  children,
}: {
  holds: PostRestoreRevealHolds | null;
  children: ReactNode;
}) {
  return <PostRestoreRevealHoldsContext value={holds}>{children}</PostRestoreRevealHoldsContext>;
}

/**
 * Holds the post-restore reveal while `pending`. A hidden pane or a closed explorer never lays
 * out, so only chrome that is on screen holds.
 */
export function usePostRestoreRevealHold(pending: boolean): void {
  const holds = useContext(PostRestoreRevealHoldsContext);
  const isOnScreen = useRetainedPanelActive();
  const isHolding = pending && isOnScreen;
  useLayoutEffect(() => {
    if (!isHolding || !holds) return;
    return holds.hold();
  }, [holds, isHolding]);
}

export function usePostRestoreRevealHeld(holds: PostRestoreRevealHolds): boolean {
  return useSyncExternalStore(holds.subscribe, holds.isHeld, holds.isHeld);
}
