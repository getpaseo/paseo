import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  unstable_cancelCallback as cancelTask,
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";

interface LayoutCommitDeferralReader {
  /**
   * True while a split workspace-switch commit is executing its children's layout effects.
   *
   * During such a commit, calling `setState` or writing an external store synchronously inside
   * `useLayoutEffect` schedules a `SyncLane` update, which makes React flush all pending passive
   * effects inside the commit's JS task instead of handing the views to the UI thread first.
   */
  isDeferred(): boolean;
}

const NEVER_DEFERRED: LayoutCommitDeferralReader = {
  isDeferred: () => false,
};

const LayoutCommitDeferralContext = createContext<LayoutCommitDeferralReader>(NEVER_DEFERRED);

/**
 * Marks commits where `value` transitions from one non-null identity to another as deferred for
 * layout-measurement updates. Children's `useLayoutEffect` hooks run before this provider's own
 * `useLayoutEffect`, so children see `isDeferred() === true` throughout that transition commit and
 * `false` on initial mount and every subsequent commit of the same value.
 */
export function LayoutCommitDeferralProvider({
  value,
  children,
}: {
  value: unknown;
  children: ReactNode;
}) {
  const currentRef = useRef(value);
  currentRef.current = value;
  const committedRef = useRef(value);

  const [reader] = useState<LayoutCommitDeferralReader>(() => ({
    isDeferred: () =>
      committedRef.current !== null &&
      currentRef.current !== null &&
      !Object.is(committedRef.current, currentRef.current),
  }));

  useLayoutEffect(() => {
    committedRef.current = value;
  }, [value]);

  return (
    <LayoutCommitDeferralContext.Provider value={reader}>
      {children}
    </LayoutCommitDeferralContext.Provider>
  );
}

/**
 * Returns a stable reader for whether the currently committing layout pass belongs to a split
 * workspace transition whose measurement state updates must run in an immediate post-commit task
 * rather than synchronously in `useLayoutEffect`. Never causes re-renders.
 */
export function useLayoutCommitDeferral(): LayoutCommitDeferralReader {
  return useContext(LayoutCommitDeferralContext);
}

/**
 * Runs `apply` synchronously unless a split transition commit is active, in which case schedules
 * `apply` in an `ImmediatePriority` task right after the commit task ends and returns a cleanup
 * that cancels the task if superseded before it runs.
 */
export function applyOrDeferLayoutUpdate(
  deferral: LayoutCommitDeferralReader,
  apply: () => void,
): (() => void) | undefined {
  if (!deferral.isDeferred()) {
    apply();
    return undefined;
  }
  const task = scheduleTask(ImmediatePriority, () => {
    apply();
  });
  return () => cancelTask(task);
}
