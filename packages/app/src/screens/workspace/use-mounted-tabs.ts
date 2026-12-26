import { useLayoutEffect, useMemo } from "react";
import type { MountedTabs, MountedTabsInput } from "@/workspace/screen-model";

/**
 * The tabs this host keeps mounted, in tab order. They are selected during render, so a newly
 * active tab is mounted in the same frame, and committed only once that render reaches the screen.
 */
export function useMountedTabs(
  mountedTabs: MountedTabs,
  { tabIds, activeTabId, retainedTabIds, cap }: MountedTabsInput,
): readonly string[] {
  const set = useMemo(() => mountedTabs.open(), [mountedTabs]);
  const input = useMemo(
    () => ({ tabIds, activeTabId, retainedTabIds, cap }),
    [tabIds, activeTabId, retainedTabIds, cap],
  );
  const mounted = useMemo(() => set.select(input), [set, input]);
  useLayoutEffect(() => {
    set.commit(input);
  }, [set, input]);
  return mounted;
}
