import { memo } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SearchField } from "@/components/ui/search-field";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";

/**
 * Compact incremental search input pinned above the sidebar's workspace list.
 *
 * Uses `<SearchField size="sm" clearOnEscape>` so hover, focus ring, clear button, Escape-to-clear,
 * and Unistyles tokens match the rest of Paseo across web, Electron, iOS, and Android.
 */
export const SidebarFilterBar = memo(function SidebarFilterBar({
  compact = false,
  onSubmitMatch,
}: {
  compact?: boolean;
  onSubmitMatch?: () => void;
}) {
  const { t } = useTranslation();
  const searchQuery = useSidebarViewStore((state) => state.searchQuery);
  const setSearchQuery = useSidebarViewStore((state) => state.setSearchQuery);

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
        onSubmitEditing={onSubmitMatch}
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
    paddingBottom: theme.spacing[2],
  },
}));
