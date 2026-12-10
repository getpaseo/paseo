import type { ReactNode } from "react";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import type { ShellHeaderVariant } from "@/shell-layout/types";
import { WorkspaceTabMeasurementScope } from "./workspace-desktop-tabs-row";
import type { WorkspaceTabDescriptor } from "./workspace-tabs-types";

/**
 * Shows `children` (full header and tab rail) or `compactHeader` directly from `ShellLayout`
 * on Frame 1 without post-paint `onLayout` measurement.
 * Without a compact header it always shows `children`, keeping the same tree so they never remount.
 */
export function AdaptiveWorkspaceChrome({
  compactHeader,
  headerVariant,
  children,
}: {
  compactHeader: ReactNode | null;
  headerVariant?: ShellHeaderVariant;
  children: ReactNode;
}) {
  const centerChrome = useCenterChromeLayout();
  const resolvedVariant = headerVariant ?? centerChrome.headerVariant;
  return (
    <WorkspaceTabMeasurementScope>
      {compactHeader === null || resolvedVariant === "full" ? children : compactHeader}
    </WorkspaceTabMeasurementScope>
  );
}

/** One pane's tabs, as its compact tab switcher and pane menu need them. */
export interface WorkspaceCompactHeaderTabs {
  tabs: WorkspaceTabDescriptor[];
  activeTabKey: string;
  actions: WorkspaceCompactHeaderActions;
}

export interface WorkspaceCompactHeaderActions {
  pane?: {
    id: string;
    splitRight?: () => void;
    splitDown?: () => void;
    toggleMaximized?: () => void;
    maximized: boolean;
  };
  closeAbove: (key: string) => Promise<void> | void;
  closeBelow: (key: string) => Promise<void> | void;
  closeOthers: (key: string) => Promise<void> | void;
}
