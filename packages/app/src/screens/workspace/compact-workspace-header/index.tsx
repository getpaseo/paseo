import { useMemo, type ReactNode } from "react";
import { CompactHeader } from "@/components/headers/compact-header";
import {
  CenterVerticalBarSlot,
  type VerticalBarGroup,
  type VerticalBarTrigger,
} from "@/window-layout";

export { MobileWorkspaceTabSwitcher } from "./tab-switcher";

interface CompactWorkspaceHeaderProps {
  headerVariant: "compact" | "full";
  isFocused: boolean;
  isLoading: boolean;
  title: string;
  /** A line under the title. */
  subtitle: ReactNode;
  inDesktopTitlebar: boolean;
  /** Leads the actions when the host has an active refusal. Omit (`null`) when healthy. */
  hostNotice: ReactNode;
  tabSwitcher: ReactNode;
  /** Workspace overflow menu (`⋯`). Always placed last in the capsule. */
  menu: ReactNode;
  explorerAction: ReactNode;
  /** Optional menu item shown inside `⋯` if Explorer overflows a short vertical bar. */
  explorerOverflowItem?: ReactNode;
}

/**
 * The workspace's compact header and vertical-bar action capsule.
 * - `headerVariant === "compact"`: renders `CompactHeader` (which routes navigation + `[hostNotice?,
 *   tabSwitcher, explorer, ⋯]` to `ToolbarChrome` on regular phones or `VerticalBarSlot` on folded Duo).
 * - `headerVariant === "full"`: mounts only the wide workspace's vertical-bar action group
 *   (`[hostNotice?, explorer, ⋯]`) at the bottom of `VerticalBarSlot` with bare icons.
 */
export function CompactWorkspaceHeader({
  headerVariant,
  isFocused,
  isLoading,
  title,
  subtitle,
  inDesktopTitlebar,
  hostNotice,
  tabSwitcher,
  menu,
  explorerAction,
  explorerOverflowItem,
}: CompactWorkspaceHeaderProps) {
  const barGroups = useMemo<readonly VerticalBarGroup[]>(() => {
    const triggers: VerticalBarTrigger[] = [];
    if (hostNotice) {
      triggers.push({ id: "host-notice", node: hostNotice, overflow: "never" });
    }
    if (headerVariant === "compact" && tabSwitcher) {
      triggers.push({ id: "tab-switcher", node: tabSwitcher, overflow: "allowed" });
    }
    if (explorerAction) {
      triggers.push({
        id: "explorer",
        node: explorerAction,
        overflow: "allowed",
        overflowMenuItem: explorerOverflowItem,
      });
    }
    if (menu) {
      triggers.push({ id: "more", node: menu, overflow: "never" });
    }
    if (triggers.length === 0) {
      return [];
    }
    return [{ id: "workspace-actions", chrome: "capsule", triggers }];
  }, [explorerAction, explorerOverflowItem, headerVariant, hostNotice, menu, tabSwitcher]);

  if (headerVariant === "full") {
    return (
      <CenterVerticalBarSlot
        active={isFocused}
        navigation={null}
        bottomGroups={barGroups}
        toolbarStyle="bare-icon"
        testID="workspace-vertical-actions"
      />
    );
  }

  return (
    <CompactHeader
      navigation="menu"
      inDesktopTitlebar={inDesktopTitlebar}
      title={title}
      titleTestID="workspace-header-title"
      subtitle={subtitle}
      loading={isLoading}
      barGroups={barGroups}
      barActive={isFocused}
    />
  );
}
