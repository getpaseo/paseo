import type { RefObject } from "react";
import type { ScrollView } from "react-native";
import type { HorizontalViewportRange } from "@/components/ui/horizontal-scroll-boundary";

export interface WorkspaceTabItemBounds {
  x: number;
  width: number;
}

export interface WorkspaceTabsScrollHandle {
  ref: RefObject<ScrollView | null>;
  onViewportChange?: (range: HorizontalViewportRange) => void;
  onItemLayout?: (key: string, bounds: WorkspaceTabItemBounds) => void;
}

// The platform files provide the runtime implementation; this declaration keeps the
// extensionless import typed for TypeScript, whose resolver does not select .web/.native files.
export declare function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
  itemKeys: readonly string[],
): WorkspaceTabsScrollHandle;
