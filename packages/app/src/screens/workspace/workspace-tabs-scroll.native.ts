import { useMemo, useRef } from "react";
import type { ScrollView } from "react-native";
import type { WorkspaceTabsScrollHandle } from "./workspace-tabs-scroll";

/** Native tab strips already expose platform scrolling; no wheel listener is needed. */
export function useWorkspaceTabsScroll(
  _enabled: boolean,
  _activeTabKey: string | null,
  _itemKeys?: readonly string[],
): WorkspaceTabsScrollHandle {
  const ref = useRef<ScrollView>(null);
  return useMemo(() => ({ ref }), []);
}
