import { memo, useCallback } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SearchField } from "@/components/ui/search-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { useSidebarModelStores } from "./model-provider";
import { openMatchedAgent } from "./open-search-target";
import { collectVisibleRows } from "./projection";
import { useSidebarWorkspaceSwitch } from "./sidebar-workspace-switch-context";

/**
 * Compact incremental search input above the sidebar's workspace list.
 *
 * Uses `<SearchField size="sm" clearOnEscape>` so hover, focus ring, clear button, Escape-to-clear,
 * and Unistyles tokens match the rest of Paseo across web, Electron, iOS, and Android. Enter opens
 * the first visible match, on its agent when the match came through one.
 */
export const SidebarFilterBar = memo(function SidebarFilterBar({
  compact = false,
}: {
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const stores = useSidebarModelStores();
  const { openWorkspace } = useSidebarWorkspaceSwitch();
  const isCompact = useIsCompactFormFactor();
  const searchQuery = useSidebarViewStore((state) => state.searchQuery);
  const setSearchQuery = useSidebarViewStore((state) => state.setSearchQuery);

  const handleSubmit = useCallback(() => {
    const { projection } = stores.visualStore.getSnapshot();
    if (!projection.searchActive) return;
    const row = collectVisibleRows(projection.sections, null)[0];
    const entry = row ? stores.entriesStore.getEntry(row.key) : undefined;
    if (!row || !entry) return;
    if (row.matchedAgent) {
      openMatchedAgent({
        serverId: entry.serverId,
        workspaceId: entry.workspaceId,
        agent: row.matchedAgent,
        isCompact,
      });
      return;
    }
    openWorkspace({ serverId: entry.serverId, workspaceId: entry.workspaceId });
  }, [isCompact, openWorkspace, stores]);

  return (
    <View
      style={compact ? styles.compactContainer : styles.desktopContainer}
      testID="sidebar-agent-filter"
    >
      <SearchField
        value={searchQuery}
        onChangeText={setSearchQuery}
        placeholder={t("sidebar.search.placeholder")}
        accessibilityLabel={t("sidebar.search.accessibilityLabel")}
        clearAccessibilityLabel={t("sidebar.search.clear")}
        size="sm"
        fullWidth
        clearOnEscape
        onSubmitEditing={handleSubmit}
        testID="sidebar-agent-filter-input"
        clearTestID="sidebar-agent-filter-clear"
      />
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  // Aligns horizontally with the sidebar list's `spacing[2]` row rail.
  // Zero bottom padding avoids doubling the workspace list's own top inset.
  desktopContainer: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[2],
    paddingBottom: 0,
  },
  // Fixed height across pointer (28pt) and touch (32pt) sm controls so pointer<->touch
  // transitions in compact mode never shift the Workspaces header below.
  compactContainer: {
    height: 40,
    justifyContent: "center",
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[2],
  },
}));
