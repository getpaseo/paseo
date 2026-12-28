import { createContext, useContext } from "react";
import type { View } from "react-native";
import type { PluginSidebarSection } from "../types";

/**
 * How the host draws an item's kit rows: full-width rows (`row`), rows inside a padded container
 * (`inline`), or rows of a menu sheet (`menu`).
 */
export type SidebarItemPresentation = "row" | "inline" | "menu" | "icon";

/** Registration kind preserved independently of menu presentation. */
export type SidebarItemKind = "row" | "icon";

/** What the host tells the kit components about the sidebar item they render in. */
export interface SidebarItemFrame {
  section: PluginSidebarSection;
  kind: SidebarItemKind;
  presentation: SidebarItemPresentation;
  title: string;
  testID: string;
  /** Enforces at most one mounted `SidebarFooterIcon` per `addSidebarFooterIcon` registration. */
  claimFooterIcon: (instanceId: string) => () => void;
  /** A row calls this before its `onPress`, so a popover that press opens anchors to it. */
  anchorTo: (node: View | null) => void;
  /** Rows offer themselves on mount, so a popover opened without a press anchors to a row. */
  offerAnchor: (node: View | null) => void;
  releaseAnchor: (node: View | null) => void;
}

export const SidebarItemFrameContext = createContext<SidebarItemFrame | null>(null);

export function useSidebarItemFrame(componentName: string): SidebarItemFrame {
  const frame = useContext(SidebarItemFrameContext);
  if (!frame) throw new Error(`${componentName} must render inside a sidebar item`);
  return frame;
}
