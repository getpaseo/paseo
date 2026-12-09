import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import type { PluginSidebarNavItem } from "@/sidebar-nav";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";

/**
 * The plugin header items under a "Plugins" header, one row each, with their icons on the avatar
 * rail and their labels on the titles' rail. The header folds the group like Pinned, and the fold
 * is remembered per device.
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
  const rowsRef = useRef<View | null>(null);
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
        <View ref={rowsRef} collapsable={false} style={styles.rows} testID="sidebar-plugins">
          {items.map((item) => (
            <PluginSidebarItem
              key={item.key}
              group={item.group}
              section="header"
              presentation="inline"
              fallbackAnchorRef={rowsRef}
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
  // The kit's header rows sit 2px apart.
  rows: {
    rowGap: theme.spacing[0.5],
    paddingBottom: theme.spacing[0.5],
  },
}));
