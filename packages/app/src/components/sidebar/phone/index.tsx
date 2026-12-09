import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarListBottomInsetsProvider,
  SidebarListFirstLineReserveProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import {
  SIDEBAR_CONTENT_END_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import { ICON_BUTTON_SIZES, mapLayout, TOUCH_TARGET } from "@/components/ui/control-geometry";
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

/** What leads the phone sidebar's list, in the two places the list can be. */
export interface PhoneListTop {
  /** Leads the list. The list's first row shares the close button's line. */
  leading: ReactNode;
  /**
   * Leads what a plugin puts in the list's place. That view is the plugin's to draw, so when no
   * row of ours leads it, the close button keeps its line to itself and the view starts below.
   */
  aboveReplacement: ReactNode;
}

/**
 * The phone sidebar's chrome around its list: what leads the list (Usage, the plugin items, and
 * the close button), and the controls floating over the list's bottom (Search, More, and New
 * workspace). `children` renders the list with what leads it; the list leaves room at its end for
 * the controls.
 */
export function PhoneSidebarChrome({
  closeButton,
  actions,
  children,
}: {
  closeButton: ReactNode;
  actions: PhoneMoreActions;
  children: (top: PhoneListTop) => ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const placement = usePhonePlacement();
  const bottomInsets = useMemo<SidebarListBottomInsets>(
    () => phoneFloatingControlsInsets(insets.bottom),
    [insets.bottom],
  );
  const leadsWithRow = placement.usage || placement.plugins.length > 0;
  const topProps = {
    placement,
    closeButton,
    rightInset: insets.right,
    onBeforeNavigate: actions.closeSidebar,
  };
  const top: PhoneListTop = {
    leading: <PhoneListTopView {...topProps} closeKeepsLine={false} />,
    aboveReplacement: <PhoneListTopView {...topProps} closeKeepsLine />,
  };
  return (
    <UsageSidebarRoot>
      <SidebarListBottomInsetsProvider insets={bottomInsets}>
        <SidebarListFirstLineReserveProvider reserve={leadsWithRow ? 0 : CLOSE_BUTTON_SIZE}>
          {children(top)}
        </SidebarListFirstLineReserveProvider>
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

/** The close button's frame: one touch target, on the list's first line. */
const CLOSE_BUTTON_SIZE = TOUCH_TARGET;

/**
 * Usage, then the Plugins group, then the rule above the list. The close button has one frame
 * whatever comes first: it is drawn over the end of the list's first line, centred on the
 * trailing glyph rail, and that line's row leaves its end free for it. Usage and the Plugins
 * header leave it here; the list's first section header reads it from the list's first-line
 * reserve. `closeKeepsLine` gives the button its line to itself, for content that cannot leave
 * room for it.
 */
function PhoneListTopView({
  placement,
  closeButton,
  rightInset,
  closeKeepsLine,
  onBeforeNavigate,
}: {
  placement: PhonePlacement;
  closeButton: ReactNode;
  rightInset: number;
  closeKeepsLine: boolean;
  onBeforeNavigate: () => void;
}) {
  const hasPlugins = placement.plugins.length > 0;
  const leadsWithRow = placement.usage || hasPlugins;
  const content = (
    <>
      {placement.usage ? (
        <View style={styles.usageRow}>
          <UsageSidebarItem />
        </View>
      ) : null}
      {hasPlugins ? (
        <PhonePluginsGroup
          items={placement.plugins}
          ruled={placement.usage}
          endReserve={placement.usage ? 0 : CLOSE_BUTTON_SIZE}
          onBeforeNavigate={onBeforeNavigate}
        />
      ) : null}
      {leadsWithRow ? <SidebarSeparator testID="sidebar-nav-separator" /> : null}
      {!leadsWithRow && closeKeepsLine ? <View style={styles.closeLine} /> : null}
      {/* Drawn after the rows it sits over, and raised above the list's rows that follow. */}
      <View style={styles.closeSlot(rightInset)}>{closeButton}</View>
    </>
  );
  // Over the list, the button reaches down onto the list's first row, so it stays in the list's
  // content. Above a plugin's view it is kept to its own box, which the view starts below.
  return closeKeepsLine ? <View>{content}</View> : content;
}

const styles = StyleSheet.create((theme) => ({
  usageRow: {
    minHeight: CLOSE_BUTTON_SIZE,
    justifyContent: "center",
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[2] + CLOSE_BUTTON_SIZE,
    marginBottom: theme.spacing[1.5],
  },
  closeLine: {
    height: CLOSE_BUTTON_SIZE,
  },
  closeSlot: (rightInset: number) => ({
    position: "absolute",
    top: 0,
    right: mapLayout(
      trailingRailMargin(ICON_BUTTON_SIZES.large),
      (margin) => theme.spacing[2] + SIDEBAR_CONTENT_END_INSET + margin + rightInset,
    ),
    zIndex: 1,
  }),
}));
