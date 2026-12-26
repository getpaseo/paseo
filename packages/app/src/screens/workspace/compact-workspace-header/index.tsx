import { useMemo, type ReactNode } from "react";
import { CenterVerticalBarSlot, CompactHeader } from "@/components/headers/compact-header";
import {
  useVerticalBarUse,
  type VerticalBarGroupSpec,
  type VerticalBarTriggerItem,
} from "@/window-layout";

export { MobileWorkspaceTabSwitcher, MobileWorkspaceTabSwitcherTrigger } from "./tab-switcher";

interface CompactWorkspaceHeaderProps {
  headerVariant: "compact" | "full";
  isFocused: boolean;
  isLoading: boolean;
  title: string;
  /** A line under the title. */
  subtitle: ReactNode;
  inDesktopTitlebar: boolean;
  /** Leads the capsule when the host has an active refusal notice, or `null`. */
  hostNotice: ReactNode;
  tabSwitcherTrigger: ReactNode;
  tabSwitcherOverflowItem: ReactNode;
  /** Compact workspace overflow menu (`⋯`, always last in the phone capsule). */
  mobileMenu: ReactNode;
  /** Desktop workspace overflow menu (`⋯`, always last in the unfolded landscape capsule). */
  desktopMenu: ReactNode;
  explorerAction: ReactNode;
  explorerOverflowItem: ReactNode;
}

/**
 * The compact workspace header and vertical-bar action groups.
 *
 * Capsule order is locked with `⋯` last:
 * - Phone (`compact`): `[hostNotice?, tabSwitcher, explorer, WorkspaceHeaderMenuMobile]`
 * - Unfolded landscape (`full`, `barUse === "actions"`): `[hostNotice?, explorer, WorkspaceHeaderMenuDesktop]`
 */
export function CompactWorkspaceHeader({
  headerVariant,
  isFocused,
  isLoading,
  title,
  subtitle,
  inDesktopTitlebar,
  hostNotice,
  tabSwitcherTrigger,
  tabSwitcherOverflowItem,
  mobileMenu,
  desktopMenu,
  explorerAction,
  explorerOverflowItem,
}: CompactWorkspaceHeaderProps) {
  const barUse = useVerticalBarUse("center");
  const isCompactHeader = headerVariant === "compact";

  const barGroups = useMemo<readonly VerticalBarGroupSpec<ReactNode>[]>(() => {
    const triggers: VerticalBarTriggerItem<ReactNode>[] = [];
    if (hostNotice) {
      triggers.push({ id: "host-notice", overflow: "never", node: hostNotice });
    }
    if (isCompactHeader && tabSwitcherTrigger) {
      triggers.push({
        id: "tab-switcher",
        overflow: "allowed",
        node: tabSwitcherTrigger,
        overflowMenuItem: tabSwitcherOverflowItem,
      });
    }
    if (explorerAction) {
      triggers.push({
        id: "explorer",
        overflow: "allowed",
        node: explorerAction,
        overflowMenuItem: explorerOverflowItem,
      });
    }
    triggers.push({
      id: "workspace-menu",
      overflow: "never",
      node: isCompactHeader ? mobileMenu : desktopMenu,
    });
    return [{ id: "workspace-actions", chrome: "capsule", triggers }];
  }, [
    desktopMenu,
    explorerAction,
    explorerOverflowItem,
    hostNotice,
    isCompactHeader,
    mobileMenu,
    tabSwitcherOverflowItem,
    tabSwitcherTrigger,
  ]);

  if (isCompactHeader) {
    return (
      <CompactHeader
        navigation="menu"
        inDesktopTitlebar={inDesktopTitlebar}
        title={title}
        titleTestID="workspace-header-title"
        subtitle={subtitle}
        loading={isLoading}
        barGroups={barGroups}
        verticalBarActive={isFocused}
      />
    );
  }

  if (barUse !== "nothing") {
    return (
      <CenterVerticalBarSlot
        activeOverride={isFocused}
        navigation={null}
        bottomGroups={barGroups}
      />
    );
  }

  return null;
}
