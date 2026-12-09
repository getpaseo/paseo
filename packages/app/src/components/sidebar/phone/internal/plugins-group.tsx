import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import type { PluginSidebarNavItem } from "@/sidebar-nav/model";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";

/**
 * The plugin header items under a "Plugins" header, drawn as pills that wrap. The header folds the
 * group like Pinned, and the fold is remembered per device.
 */
export function PhonePluginsGroup({
  items,
  ruled,
  endReserve,
  onBeforeNavigate,
}: {
  items: readonly PluginSidebarNavItem[];
  /** False when nothing above draws the rule. */
  ruled: boolean;
  /** See `SidebarSectionHeader`. */
  endReserve: number;
  onBeforeNavigate: () => void;
}) {
  const { t } = useTranslation();
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedPlugins);
  const toggle = useSidebarCollapsedSectionsStore((state) => state.togglePluginsCollapsed);
  const pillsRef = useRef<View | null>(null);
  return (
    <View style={styles.group}>
      <SidebarSectionHeader
        title={t("sidebar.plugins.title")}
        collapsed={collapsed}
        onToggle={toggle}
        ruled={ruled}
        endReserve={endReserve}
        testID="sidebar-plugins-header"
      />
      {collapsed ? null : (
        <View ref={pillsRef} collapsable={false} style={styles.pills} testID="sidebar-plugins">
          {items.map((item) => (
            <PluginSidebarItem
              key={item.key}
              group={item.group}
              section="header"
              presentation="pill"
              fallbackAnchorRef={pillsRef}
              onBeforeNavigate={onBeforeNavigate}
            />
          ))}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  group: {
    paddingHorizontal: theme.spacing[2],
  },
  // Each pill takes presses across a full touch line, so the lines touch and only the columns
  // need a gap.
  pills: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingBottom: theme.spacing[1.5],
  },
}));
