import { useMemo, useRef, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { placeSidebarNavItemsForPhone, type PhonePlacement } from "@/sidebar-nav/phone-placement";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";
import { UsageSidebarItem, UsageSidebarRoot } from "@/usage";
import {
  PhoneFloatingControls,
  phoneFloatingControlsInsets,
  type PhoneMoreActions,
} from "./internal/floating-controls";

export type { PhoneMoreActions };

/**
 * The phone sidebar's chrome around its list: what leads the list (Usage, the plugin items, and
 * the close button), and the controls floating over the list's bottom (Search, More, and New
 * workspace). `children` renders the list with the leading content it is given; the list leaves
 * room at its end for the controls.
 */
export function PhoneSidebarChrome({
  closeButton,
  actions,
  children,
}: {
  closeButton: ReactNode;
  actions: PhoneMoreActions;
  children: (leading: ReactNode) => ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const placement = usePhonePlacement();
  const bottomInsets = useMemo<SidebarListBottomInsets>(
    () => phoneFloatingControlsInsets(insets.bottom),
    [insets.bottom],
  );
  const leading = (
    <PhoneListTop
      placement={placement}
      closeButton={closeButton}
      onBeforeNavigate={actions.closeSidebar}
    />
  );
  return (
    <UsageSidebarRoot>
      <SidebarListBottomInsetsProvider insets={bottomInsets}>
        {children(leading)}
      </SidebarListBottomInsetsProvider>
      <PhoneFloatingControls
        placement={placement}
        actions={actions}
        bottomSafeArea={insets.bottom}
      />
    </UsageSidebarRoot>
  );
}

function usePhonePlacement(): PhonePlacement {
  const { items: header } = useSidebarNavItems("header");
  const { items: footer } = useSidebarNavItems("footer");
  return useMemo(() => placeSidebarNavItemsForPhone(header, footer), [header, footer]);
}

/** Usage, then the plugin items, with the close button on the first row's trailing edge. */
function PhoneListTop({
  placement,
  closeButton,
  onBeforeNavigate,
}: {
  placement: PhonePlacement;
  closeButton: ReactNode;
  onBeforeNavigate: () => void;
}) {
  const groupRef = useRef<View | null>(null);
  const rows: ReactNode[] = [];
  if (placement.usage) {
    rows.push(
      <View key="usage" style={styles.usage}>
        <UsageSidebarItem />
      </View>,
    );
  }
  for (const item of placement.plugins) {
    rows.push(
      <PluginSidebarItem
        key={item.key}
        group={item.group}
        section="header"
        fallbackAnchorRef={groupRef}
        onBeforeNavigate={onBeforeNavigate}
      />,
    );
  }
  const [firstRow, ...restRows] = rows;
  return (
    <>
      <View ref={groupRef} collapsable={false} style={styles.top}>
        <View style={styles.firstRow}>
          <View style={styles.firstRowItem}>{firstRow}</View>
          {closeButton}
        </View>
        {restRows}
      </View>
      <SidebarSeparator testID="sidebar-nav-separator" />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  top: {
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1.5],
    gap: 2,
  },
  firstRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  firstRowItem: {
    flex: 1,
    minWidth: 0,
  },
  usage: {
    paddingHorizontal: theme.spacing[2],
  },
}));
