import { memo, useMemo, type ComponentType, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import {
  leadingLineGap,
  SIDEBAR_CONTENT_END_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import {
  ICON_BUTTON_SIZES,
  iconSizeFor,
  mapLayout,
  TOUCH_TARGET,
} from "@/components/ui/control-geometry";
import { SidebarSectionRule } from "@/components/sidebar/sidebar-section-header";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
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

const NO_BOTTOM_INSETS: SidebarListBottomInsets = { list: 0, toasts: 0 };

/**
 * The phone sidebar's chrome around its list: what leads the list (Usage, the plugin items, and
 * the close button), and the controls floating over the list's bottom (Search, More, and New
 * workspace). `children` renders the list with what leads it; the list leaves room at its end for
 * the controls. When `enabled` is false, the wrapper providers stay mounted so the sidebar list
 * keeps its tree identity across compact <-> wide transitions.
 */
export const PhoneSidebarChrome = memo(function PhoneSidebarChrome({
  enabled = true,
  closeButton,
  actions,
  children,
}: {
  enabled?: boolean;
  closeButton: ReactNode;
  actions: PhoneMoreActions;
  /** Renders the list, led by `top`, or what a plugin puts in the list's place, under `top`. */
  children: (top: ReactNode) => ReactNode;
}) {
  const { safeArea } = useViewportSnapshot();
  const { arrangement } = useSidebarArrangement("compact");
  const top = useMemo(
    () => ({
      leading: shownSidebarItems(arrangement.listTop),
      plugins: shownSidebarItems(arrangement.plugins),
    }),
    [arrangement],
  );
  const bottomInsets = useMemo<SidebarListBottomInsets>(
    () => (enabled ? phoneFloatingControlsInsets(safeArea.bottom) : NO_BOTTOM_INSETS),
    [enabled, safeArea.bottom],
  );
  const listTop = useMemo(
    () =>
      enabled ? (
        <PhoneListTopView
          top={top}
          closeButton={closeButton}
          rightInset={safeArea.right}
          onBeforeNavigate={actions.closeSidebar}
        />
      ) : undefined,
    [actions.closeSidebar, closeButton, enabled, safeArea.right, top],
  );
  return (
    <UsageSidebarRoot>
      <SidebarListBottomInsetsProvider insets={bottomInsets}>
        {children(listTop)}
      </SidebarListBottomInsetsProvider>
      {enabled ? (
        <PhoneFloatingControls
          more={arrangement.more}
          actions={actions}
          bottomSafeArea={safeArea.bottom}
        />
      ) : null}
    </UsageSidebarRoot>
  );
});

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
 * Top of list, then the Plugins group, then the rule above the list. The close button sits at the
 * end of the first line, centred on the trailing glyph rail. A Top of list row leaves its end free
 * for it. Without one, the button keeps that line to itself, because the first section header's
 * chevron sits on the same rail. Either way the first bar follows the line as it follows a section.
 */
const PhoneListTopView = memo(function PhoneListTopView({
  top,
  closeButton,
  rightInset,
  onBeforeNavigate,
}: {
  top: ListTopItems;
  closeButton: ReactNode;
  rightInset: number;
  onBeforeNavigate: () => void;
}) {
  const hasLeading = top.leading.length > 0;
  const hasPlugins = top.plugins.length > 0;
  return (
    <View>
      <View style={styles.leadingLine}>
        {hasLeading ? (
          top.leading.map((item) => {
            const Row = LIST_TOP_ROWS[item.id];
            return (
              <View key={item.key} style={styles.leadingRow}>
                <Row />
              </View>
            );
          })
        ) : (
          <View style={styles.closeLine} />
        )}
      </View>
      {hasPlugins ? (
        <PhonePluginsGroup
          items={top.plugins}
          ruled={hasLeading}
          onBeforeNavigate={onBeforeNavigate}
        />
      ) : null}
      {hasLeading || hasPlugins ? <SidebarSectionRule testID="sidebar-nav-separator" /> : null}
      {/* Drawn after the row it sits over, so it takes the presses there. */}
      <View style={styles.closeSlot(rightInset)}>{closeButton}</View>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  leadingLine: {
    marginBottom: leadingLineGap(CLOSE_BUTTON_SIZE, iconSizeFor("md")),
  },
  leadingRow: {
    minHeight: CLOSE_BUTTON_SIZE,
    justifyContent: "center",
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[2] + CLOSE_BUTTON_SIZE,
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
