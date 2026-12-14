import { useRef, type RefObject } from "react";
import type { ScrollView } from "react-native";

/** Native tab strips already expose platform scrolling; no wheel listener is needed. */
export function useWorkspaceTabsScroll(
  _enabled: boolean,
  _activeTabKey: string | null,
): RefObject<ScrollView | null> {
  return useRef<ScrollView>(null);
}
