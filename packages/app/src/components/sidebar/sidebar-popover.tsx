import type { ReactNode } from "react";
import { MenuRoot } from "@/components/ui/menu";
import { PluginPopoverSurface, usePluginPopoverAnchor } from "@/plugins/popover";
import type { SidebarSection } from "@/sidebar-nav/model";

/**
 * The popover a sidebar item opens: anchored to the item on wide layouts, a bottom sheet on
 * compact ones. Plugin items open it this way:
 * `SidebarPopoverRoot` around the item, `useSidebarPopoverAnchor` on the element to anchor to,
 * and `SidebarPopoverSurface` for the body.
 */
export function SidebarPopoverRoot({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <MenuRoot compactMode="sheet" open={open} onOpenChange={onOpenChange}>
      {children}
    </MenuRoot>
  );
}

export const useSidebarPopoverAnchor = usePluginPopoverAnchor;

const PLACEMENT = {
  header: { side: "right", align: "start" },
  footer: { side: "top", align: "start" },
} as const satisfies Record<SidebarSection, { side: string; align: string }>;

export function SidebarPopoverSurface({
  section,
  title,
  sheetTrailing,
  testID,
  children,
}: {
  section: SidebarSection;
  /** The bottom sheet's title. */
  title: string;
  /** Controls on the right of the bottom sheet's title. */
  sheetTrailing?: ReactNode;
  testID: string;
  children: ReactNode;
}) {
  const placement = PLACEMENT[section];
  return (
    <PluginPopoverSurface
      sheetTitle={title}
      sheetTrailing={sheetTrailing}
      side={placement.side}
      align={placement.align}
      offset={8}
      testID={testID}
    >
      {children}
    </PluginPopoverSurface>
  );
}
