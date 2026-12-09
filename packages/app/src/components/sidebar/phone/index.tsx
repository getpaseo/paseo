import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { placeSidebarNavItemsForPhone, type PhonePlacement } from "@/sidebar-nav/phone-placement";
import { useSidebarNavItems } from "@/sidebar-nav/use-sidebar-nav-items";
import { UsageSidebarItem, UsageSidebarRoot } from "@/usage";
import {
  PhoneFloatingControls,
  phoneFloatingControlsInsets,
  type PhoneMoreActions,
} from "./internal/floating-controls";
import { PhonePluginsGroup } from "./internal/plugins-group";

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

/**
 * Usage, then the Plugins group. The close button rides the first row's trailing edge: Usage, else
 * the Plugins header, else a row of its own.
 */
function PhoneListTop({
  placement,
  closeButton,
  onBeforeNavigate,
}: {
  placement: PhonePlacement;
  closeButton: ReactNode;
  onBeforeNavigate: () => void;
}) {
  const hasPlugins = placement.plugins.length > 0;
  const closeOnPlugins = !placement.usage && hasPlugins;
  return (
    <>
      {closeOnPlugins ? null : (
        <View style={styles.firstRow}>
          <View style={styles.firstRowItem}>{placement.usage ? <UsageSidebarItem /> : null}</View>
          {closeButton}
        </View>
      )}
      {hasPlugins ? (
        <PhonePluginsGroup
          items={placement.plugins}
          ruled={!closeOnPlugins}
          headerActions={closeOnPlugins ? closeButton : undefined}
          onBeforeNavigate={onBeforeNavigate}
        />
      ) : null}
      <SidebarSeparator testID="sidebar-nav-separator" />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  firstRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[1.5],
  },
  firstRowItem: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: theme.spacing[2],
  },
}));
