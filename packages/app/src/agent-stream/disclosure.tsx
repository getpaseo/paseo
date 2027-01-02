import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import type { DisclosureTriggerEdge, StreamViewportHandle } from "./strategy";

/**
 * Runs a disclosure's state change. Inside a timeline row, the trigger keeps its screen
 * position through the change; elsewhere `apply` runs as is. A trigger below the content it
 * opens passes `triggerEdge: "bottom"`.
 */
export type DisclosureHold = (
  apply: () => void,
  options?: { triggerEdge?: DisclosureTriggerEdge },
) => void;

const applyInPlace: DisclosureHold = (apply) => apply();

const DisclosureHoldContext = createContext<DisclosureHold>(applyInPlace);
const RowCollapseContext = createContext<(apply: () => void) => void>(applyInPlace);

export function DisclosureRow({
  rowId,
  viewportRef,
  children,
}: {
  rowId: string;
  viewportRef: RefObject<StreamViewportHandle | null>;
  children: ReactNode;
}) {
  const hold = useMemo<DisclosureHold>(
    () => (apply, options) => {
      const viewport = viewportRef.current;
      if (viewport) {
        viewport.holdRow(rowId, apply, options?.triggerEdge ?? "top");
      } else {
        apply();
      }
    },
    [rowId, viewportRef],
  );
  const collapse = useMemo(
    () => (apply: () => void) => {
      const viewport = viewportRef.current;
      if (viewport) {
        viewport.collapseRow(rowId, apply);
      } else {
        apply();
      }
    },
    [rowId, viewportRef],
  );
  return (
    <DisclosureHoldContext.Provider value={hold}>
      <RowCollapseContext.Provider value={collapse}>{children}</RowCollapseContext.Provider>
    </DisclosureHoldContext.Provider>
  );
}

/** Call with the toggle's state change: `hold(() => setExpanded(!expanded))`. */
export function useDisclosureHold(): DisclosureHold {
  return useContext(DisclosureHoldContext);
}

/**
 * Whether to show content that something other than the reader opens and closes: `open`, plus the
 * commit after it turns false while closing still `shrinks` the row, so the viewport can place a
 * reader who is inside the row before it gets shorter. A hidden panel cannot place anyone, so
 * closing also waits until the panel is shown.
 */
export function useDeferredCollapse(open: boolean, shrinks: boolean): boolean {
  const collapse = useContext(RowCollapseContext);
  const [held, setHeld] = useState(open);
  const active = useRetainedPanelActive({ subscribe: held });
  // A shown panel gets its effects back children first, so in that commit the viewport around this
  // row cannot place anyone yet. It can from the next commit on.
  const [shown, setShown] = useState(active);
  useEffect(() => setShown(active), [active]);
  if (open && !held) setHeld(true);
  useLayoutEffect(() => {
    if (open || !held || !active || !shown) return;
    const release = () => setHeld(false);
    if (shrinks) {
      collapse(release);
    } else {
      release();
    }
  }, [active, collapse, held, open, shown, shrinks]);
  return open || held;
}
