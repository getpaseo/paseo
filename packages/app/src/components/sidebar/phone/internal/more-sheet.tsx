import type { PhoneShortcut } from "@/sidebar-nav/phone-shortcuts";
import { ShortcutRows } from "./shortcut-rows";
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { isIOS } from "@/constants/platform";
import { View, type Insets, type StyleProp, type ViewStyle } from "react-native";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import { SidebarHelpMenuItems } from "@/components/sidebar/sidebar-help-menu";
import { Icon } from "@/components/ui/icon";
import {
  useIconButtonChromeHitSlop,
  type IconButtonChromeState,
} from "@/components/ui/icon-button-chrome";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { shownSidebarItems, type PluginSidebarNavItem, type SidebarPlace } from "@/sidebar-nav";
import { useOpenSidebarUsage, useUsageInSidebar } from "@/usage";

/** What the More sheet's rows do. The sidebar owns these. */
export interface PhoneMoreActions {
  closeSidebar: () => void;
  onAddProject: () => void;
  /** iOS places Settings in either the sidebar or the More sheet. */
  onSettings: () => void;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}

const helpLeading = <Icon name="help" size="sm" tone="muted" />;

const HELP_PAGE_ID = "help";

/** Help stays in More so the menu is available even when every shortcut is pinned. */
export function PhoneMoreSheet({
  place,
  shortcuts,
  actions,
  triggerStyle,
  triggerHitSlop,
}: {
  place: SidebarPlace<PluginSidebarNavItem<"footer">>;
  shortcuts?: readonly PhoneShortcut[];
  actions: PhoneMoreActions;
  triggerStyle: (state: IconButtonChromeState) => StyleProp<ViewStyle>;
  triggerHitSlop?: Insets;
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [hostsOpen, setHostsOpen] = useState(false);
  const openHosts = useCallback(() => setHostsOpen(true), []);
  const triggerRef = useRef<View | null>(null);
  const defaultHitSlop = useIconButtonChromeHitSlop("floating");
  const resolvedHitSlop = triggerHitSlop ?? defaultHitSlop;

  // The native sheet mounts in a portal outside UsageSidebarRoot. Capture the action here.
  const openUsage = useOpenSidebarUsage();
  const { inSidebar: usageInSidebar } = useUsageInSidebar();

  const { closeSidebar } = actions;
  const helpLabel = t("sidebar.help.trigger");

  const beforePluginNavigate = useCallback(() => {
    setOpen(false);
    closeSidebar();
  }, [closeSidebar]);

  const pages = useMemo(
    (): MenuPageDefinition[] => [
      { id: HELP_PAGE_ID, title: helpLabel, content: <SidebarHelpMenuItems /> },
    ],
    [helpLabel],
  );

  const rows: readonly PhoneShortcut[] = shortcuts ?? [
    ...(!usageInSidebar ? [{ kind: "action", key: "usage" } as const] : []),
    { kind: "action", key: "archived" },
    { kind: "action", key: "schedules" },
    { kind: "action", key: "plugins" },
    ...shownSidebarItems(place).map(
      (item) => ({ kind: "plugin", key: item.key, item, section: "footer" }) as const,
    ),
    { kind: "action", key: "add-project" },
  ];

  const menuContext = useMemo(
    () => ({ anchor: triggerRef, openHosts, openUsage, beforeNavigate: beforePluginNavigate }),
    [openHosts, openUsage, beforePluginNavigate],
  );
  const menu = (
    <DropdownMenu open={open} onOpenChange={setOpen} compactMode="sheet">
      <DropdownMenuTrigger
        ref={triggerRef}
        style={triggerStyle}
        hitSlop={resolvedHitSlop}
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.actions.more")}
        testID="sidebar-more"
      >
        <Icon name="more" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        sheetTitle={t("sidebar.actions.more")}
        pages={pages}
        scrollable
        testID="sidebar-more-sheet"
      >
        <ShortcutRows rows={rows} actions={actions} menu={menuContext} />
        {shortcuts && rows.length > 0 && rows[rows.length - 1]?.key !== "add-project" ? (
          <DropdownMenuSeparator />
        ) : null}
        <DropdownMenuSubTrigger id={HELP_PAGE_ID} testID="sidebar-help" leading={helpLeading}>
          {helpLabel}
        </DropdownMenuSubTrigger>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (!isIOS) return menu;

  return (
    <>
      {menu}
      <SidebarHostPicker
        label={t("sidebar.actions.hosts")}
        open={hostsOpen}
        onOpenChange={setHostsOpen}
        anchorRef={triggerRef}
        onAddHost={actions.onAddHost}
        onManageHosts={actions.onManageHosts}
        onOpenHostSettings={actions.onOpenHostSettings}
      />
    </>
  );
}
