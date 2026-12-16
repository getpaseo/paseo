import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
  SidebarDisplayPreferencesMenu,
} from "@/components/sidebar/display-preferences/menu";
import { sectionActionSlot } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";

/**
 * The Workspaces section header. It carries the display menu, which is the way back out of a
 * filter, so a list that a filter emptied still shows it. `ruled` is false when nothing sits
 * above it in the list and the nav separator already draws the line; `peek` is as on
 * `SidebarSectionHeader`.
 *
 * While a sidebar search query is active (`hasActiveSearchQuery`), the header displays expanded
 * and ignores collapse clicks so the user's persisted collapse preference is restored untouched
 * once the search query clears.
 */
export function WorkspacesSectionHeader({
  ruled,
  peek,
  hasActiveSearchQuery = false,
}: {
  ruled: boolean;
  peek: boolean;
  hasActiveSearchQuery?: boolean;
}) {
  const isCompact = useIsCompactFormFactor();
  const persistedCollapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedWorkspaces);
  const togglePersisted = useSidebarCollapsedSectionsStore(
    (state) => state.toggleWorkspacesCollapsed,
  );
  const collapsed = persistedCollapsed && !hasActiveSearchQuery;
  const toggle = useCallback(() => {
    if (hasActiveSearchQuery) return;
    togglePersisted();
  }, [hasActiveSearchQuery, togglePersisted]);
  return (
    <SidebarSectionHeader
      title="Workspaces"
      collapsed={collapsed}
      onToggle={toggle}
      ruled={ruled}
      showRule={false}
      peek={peek}
      testID="sidebar-workspaces-section-header"
      actions={isCompact ? undefined : displayMenuAction}
    />
  );
}

function DisplayMenuAction() {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <View style={styles.railSlot}>
          <SidebarDisplayPreferencesMenu />
        </View>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>Display preferences</Text>
      </TooltipContent>
    </Tooltip>
  );
}

// One element for every render, so the header's `actions` prop keeps its identity.
const displayMenuAction = <DisplayMenuAction />;

const styles = StyleSheet.create((theme) => ({
  railSlot: sectionActionSlot(SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE),
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
