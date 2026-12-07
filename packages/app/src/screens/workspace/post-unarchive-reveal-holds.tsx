import {
  createContext,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";

/**
 * Workspace chrome mounted behind the `Unarchiving...` gate that has nothing to show until a layout
 * pass answers it. The gate stays up while any on-screen chrome holds it.
 */
export interface PostUnarchiveRevealHolds {
  hold: () => () => void;
  subscribe: (listener: () => void) => () => void;
  isHeld: () => boolean;
}

export function createPostUnarchiveRevealHolds(): PostUnarchiveRevealHolds {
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

const PostUnarchiveRevealHoldsContext = createContext<PostUnarchiveRevealHolds | null>(null);

/** `holds` is null outside a post-unarchive handoff, so chrome mounting normally never holds. */
export function PostUnarchiveRevealHoldsProvider({
  holds,
  children,
}: {
  holds: PostUnarchiveRevealHolds | null;
  children: ReactNode;
}) {
  return (
    <PostUnarchiveRevealHoldsContext value={holds}>{children}</PostUnarchiveRevealHoldsContext>
  );
}

/**
 * Holds the post-unarchive reveal while `pending`. A hidden pane or a closed explorer never lays
 * out, so only chrome that is on screen holds.
 */
export function usePostUnarchiveRevealHold(pending: boolean): void {
  const holds = useContext(PostUnarchiveRevealHoldsContext);
  const isOnScreen = useRetainedPanelActive();
  const isHolding = pending && isOnScreen;
  useLayoutEffect(() => {
    if (!isHolding || !holds) return;
    return holds.hold();
  }, [holds, isHolding]);
}

export function usePostUnarchiveRevealHeld(holds: PostUnarchiveRevealHolds): boolean {
  return useSyncExternalStore(holds.subscribe, holds.isHeld, holds.isHeld);
}
