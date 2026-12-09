import { useMemo, type ComponentType, type ReactNode } from "react";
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
import {
  shownSidebarItems,
  useSidebarArrangement,
  type PluginSidebarNavItem,
  type SidebarArrangement,
} from "@/sidebar-nav";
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
  const { arrangement } = useSidebarArrangement("compact");
  const top = useMemo(
    () => ({
      leading: shownSidebarItems(arrangement.listTop),
      plugins: shownSidebarItems(arrangement.plugins),
    }),
    [arrangement],
  );
  const bottomInsets = useMemo<SidebarListBottomInsets>(
    () => phoneFloatingControlsInsets(insets.bottom),
    [insets.bottom],
  );
  const leadsWithRow = top.leading.length > 0 || top.plugins.length > 0;
  const topProps = {
    top,
    closeButton,
    rightInset: insets.right,
    onBeforeNavigate: actions.closeSidebar,
  };
  const listTop: PhoneListTop = {
    leading: <PhoneListTopView {...topProps} closeKeepsLine={false} />,
    aboveReplacement: <PhoneListTopView {...topProps} closeKeepsLine />,
  };
  return (
    <UsageSidebarRoot>
      <SidebarListBottomInsetsProvider insets={bottomInsets}>
        <SidebarListFirstLineReserveProvider reserve={leadsWithRow ? 0 : CLOSE_BUTTON_SIZE}>
          {children(listTop)}
        </SidebarListFirstLineReserveProvider>
      </SidebarListBottomInsetsProvider>
      <PhoneFloatingControls
        more={arrangement.more}
        actions={actions}
        bottomSafeArea={insets.bottom}
      />
    </UsageSidebarRoot>
  );
}

type ListTopItem = SidebarArrangement<"compact">["listTop"]["entries"][number]["item"];

/** What the list top draws: the Top of list items, then the plugin pills. */
interface ListTopItems {
  leading: ListTopItem[];
  plugins: PluginSidebarNavItem[];
}

/** A row for each item Top of list can hold. */
const LIST_TOP_ROWS = {
  usage: UsageSidebarItem,
} satisfies Record<ListTopItem["id"], ComponentType>;

/** The close button's frame: one touch target, on the list's first line. */
const CLOSE_BUTTON_SIZE = TOUCH_TARGET;

/**
 * Top of list, then the Plugins group, then the rule above the list. The close button has one frame
 * whatever comes first: it is drawn over the end of the list's first line, centred on the
 * trailing glyph rail, and that line's row leaves its end free for it. Top of list and the Plugins
 * header leave it here; the list's first section header reads it from the list's first-line
 * reserve. `closeKeepsLine` gives the button its line to itself, for content that cannot leave
 * room for it.
 */
function PhoneListTopView({
  top,
  closeButton,
  rightInset,
  closeKeepsLine,
  onBeforeNavigate,
}: {
  top: ListTopItems;
  closeButton: ReactNode;
  rightInset: number;
  closeKeepsLine: boolean;
  onBeforeNavigate: () => void;
}) {
  const hasLeading = top.leading.length > 0;
  const hasPlugins = top.plugins.length > 0;
  const leadsWithRow = hasLeading || hasPlugins;
  const content = (
    <>
      {top.leading.map((item) => {
        const Row = LIST_TOP_ROWS[item.id];
        return (
          <View key={item.key} style={styles.leadingRow}>
            <Row />
          </View>
        );
      })}
      {hasPlugins ? (
        <PhonePluginsGroup
          items={top.plugins}
          ruled={hasLeading}
          endReserve={hasLeading ? 0 : CLOSE_BUTTON_SIZE}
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
  leadingRow: {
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
