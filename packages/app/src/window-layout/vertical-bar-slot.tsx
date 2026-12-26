import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Portal, PortalHost } from "@gorhom/portal";
import { NavigationContext } from "expo-router/react-navigation";
import { StyleSheet, View } from "react-native";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { FLOATING_GAP } from "@/components/ui/floating-control";
import {
  ToolbarCapsule,
  ToolbarGroup,
  ToolbarPill,
  type ToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { RawKeyboardTranslateView, useTargetRawKeyboardHeight } from "@/keyboard/shift";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import { useWindowLayout } from "./context";
import { hasUsableVerticalBar } from "./model";
import {
  fitVerticalBarGroups,
  measureStackedBarHeight,
  resolveAvailableBarHeight,
  resolveVerticalBarColumnFrame,
  resolveVerticalBarUse,
  type VerticalBarGroupChrome,
  type VerticalBarOverflowPolicy,
  type VerticalBarRegion,
  type VerticalBarUse,
} from "./vertical-bar-model";

const HOST = "vertical-bar-slot";
const EMPTY_GROUPS: readonly VerticalBarGroup[] = [];
const EMPTY_OVERFLOW_ITEMS: readonly ReactNode[] = [];

export interface VerticalBarTrigger {
  readonly id: string;
  readonly node: ReactNode;
  readonly overflow?: VerticalBarOverflowPolicy;
  /** Rendered inside the bar's More menu when this trigger overflows due to tight height. */
  readonly overflowMenuItem?: ReactNode;
}

export interface VerticalBarGroup {
  readonly id: string;
  readonly chrome: VerticalBarGroupChrome;
  readonly triggers: readonly VerticalBarTrigger[];
}

export interface VerticalBarSlotProps {
  /** Only the focused, uncovered surface's slot is visible and interactive. */
  active: boolean;
  /** Navigation control (`Open menu` / `Back`) pinned at the top of the bar (`y = bar.y`). */
  navigation?: ReactNode;
  /** Action groups stacked from the bottom of the bar, riding smoothly above the keyboard. */
  bottomGroups?: readonly VerticalBarGroup[];
  /** Explicit style override (e.g. `"bare-icon"` for wide workspace surfaces that keep bare icons). */
  toolbarStyle?: ToolbarStyle;
  testID?: string;
}

const VerticalBarOverflowContext = createContext<readonly ReactNode[]>(EMPTY_OVERFLOW_ITEMS);

/** Reads menu items for any vertical-bar triggers that overflowed due to tight bar height. */
export function useVerticalBarOverflowItems(): readonly ReactNode[] {
  return useContext(VerticalBarOverflowContext);
}

/**
 * Resolves how much chrome `region` should place in the vertical bar on the current viewport.
 * Keeps raw `WindowLayout` reads inside `@/window-layout`.
 */
export function useVerticalBarUse(region: VerticalBarRegion): VerticalBarUse {
  const layout = useWindowLayout();
  const isCompact = useIsCompactFormFactor();
  return resolveVerticalBarUse({
    hasVerticalBar: hasUsableVerticalBar(layout),
    canDockSidebars: !isCompact,
    region,
  });
}

/**
 * Portal host mounted in `app/_layout.tsx` right after `workspaceChrome` — before `CommandCenter`,
 * `FloatingPanelPortalHost`, and `BottomSheetModalProvider` — so overlays and sheets naturally
 * layer above the vertical bar by tree order.
 */
export function VerticalBarSlotHost() {
  return <PortalHost name={HOST} />;
}

function VerticalBarGroupItem({
  group,
  toolbarStyle,
}: {
  group: VerticalBarGroup;
  toolbarStyle?: ToolbarStyle;
}) {
  const nodes = group.triggers.map((trigger) => (
    <Fragment key={trigger.id}>{trigger.node}</Fragment>
  ));
  if (group.chrome === "standalone") {
    return nodes;
  }
  return (
    <ToolbarCapsule
      orientation="vertical"
      toolbarStyle={toolbarStyle}
      testID={`vertical-bar-group-${group.id}`}
    >
      {nodes}
    </ToolbarCapsule>
  );
}

/**
 * Places a surface's navigation pill at the top of the system vertical bar and its action groups
 * stacked from the bottom for thumb reach. Supports both leading (folded landscape) and trailing
 * (folded portrait, unfolded landscape) bars, centers a `>= 48pt` unclipped column on the 44pt
 * system guide, and tracks raw keyboard height smoothly on the UI thread.
 */
export function VerticalBarSlot({
  active,
  navigation = null,
  bottomGroups = EMPTY_GROUPS,
  toolbarStyle,
  testID = "vertical-bar-slot",
}: VerticalBarSlotProps) {
  const layout = useWindowLayout();
  const targetRawKeyboardHeight = useTargetRawKeyboardHeight();

  const bar = layout && hasUsableVerticalBar(layout) ? layout.verticalBar : null;
  const viewportHeight = layout?.bounds.height ?? 0;

  const hasNavigation = navigation !== null && navigation !== undefined && navigation !== false;
  const fitted = useMemo(() => {
    if (!bar) {
      return {
        visibleGroups: [] as VerticalBarGroup[],
        overflowedTriggers: [] as VerticalBarTrigger[],
      };
    }
    const availableHeight = resolveAvailableBarHeight({
      verticalBar: bar,
      viewportHeight,
      rawKeyboardHeight: targetRawKeyboardHeight,
    });
    return fitVerticalBarGroups<VerticalBarTrigger, VerticalBarGroup>({
      groups: bottomGroups,
      availableHeight,
      hasNavigation,
    });
  }, [bar, bottomGroups, hasNavigation, targetRawKeyboardHeight, viewportHeight]);

  const overflowMenuItems = useMemo(() => {
    const items = fitted.overflowedTriggers
      .map((trigger) => trigger.overflowMenuItem)
      .filter((item): item is ReactNode => item !== null && item !== undefined && item !== false);
    return items.length > 0 ? items : EMPTY_OVERFLOW_ITEMS;
  }, [fitted.overflowedTriggers]);

  if (!bar) {
    return null;
  }

  const column = resolveVerticalBarColumnFrame({
    verticalBar: bar,
    viewportHeight,
  });
  const stackedHeight = measureStackedBarHeight({
    hasNavigation,
    groups: fitted.visibleGroups,
  });
  const maxLift = Math.max(0, bar.height - stackedHeight);

  return (
    <Portal hostName={HOST}>
      <View
        testID={testID}
        dataSet={WINDOW_OVERLAY_HOST_DATASET}
        style={[
          styles.column,
          { left: column.left, top: column.top, width: column.width, height: column.height },
          !active && styles.hidden,
        ]}
        pointerEvents="box-none"
      >
        <RetainedPanelActivity active={active}>
          <VerticalBarOverflowContext.Provider value={overflowMenuItems}>
            {hasNavigation ? (
              <View
                style={styles.topSlot}
                pointerEvents="box-none"
                testID="vertical-bar-navigation"
              >
                <ToolbarPill toolbarStyle={toolbarStyle}>{navigation}</ToolbarPill>
              </View>
            ) : null}
            {fitted.visibleGroups.length > 0 ? (
              <RawKeyboardTranslateView
                enabled={active}
                bottomMargin={column.bottomMargin}
                keyboardGap={FLOATING_GAP}
                maxLift={maxLift}
                pointerEvents="box-none"
                style={styles.bottomSlot}
                testID="vertical-bar-bottom"
              >
                <ToolbarGroup orientation="vertical" toolbarStyle={toolbarStyle}>
                  {fitted.visibleGroups.map((group) => (
                    <VerticalBarGroupItem
                      key={group.id}
                      group={group}
                      toolbarStyle={toolbarStyle}
                    />
                  ))}
                </ToolbarGroup>
              </RawKeyboardTranslateView>
            ) : null}
          </VerticalBarOverflowContext.Provider>
        </RetainedPanelActivity>
      </View>
    </Portal>
  );
}

function useOptionalRouteFocused(): boolean {
  const navigation = useContext(NavigationContext);
  const subscribeToRoute = useCallback(
    (listener: () => void) => {
      if (!navigation) return () => {};
      const removeFocus = navigation.addListener("focus", listener);
      const removeBlur = navigation.addListener("blur", listener);
      return () => {
        removeFocus();
        removeBlur();
      };
    },
    [navigation],
  );
  const readRoute = useCallback(() => navigation?.isFocused() ?? true, [navigation]);
  return useSyncExternalStore(subscribeToRoute, readRoute, readRoute);
}

/**
 * Isolates the mobile-panel overlay and route-focus subscriptions below the screen header so
 * opening a sidebar or explorer never re-renders the enclosing screen or rebuilds its triggers.
 */
export function CenterVerticalBarSlot({
  active: activeOverride,
  navigation,
  bottomGroups,
  toolbarStyle,
  testID,
}: Omit<VerticalBarSlotProps, "active"> & { active?: boolean }) {
  const isRouteFocused = useOptionalRouteFocused();
  const isCompact = useIsCompactFormFactor();
  const isFocused = activeOverride ?? isRouteFocused;
  const active = usePanelStore(
    (state) => isFocused && (!isCompact || selectPresentedMobilePanel(state) === "agent"),
  );
  return (
    <VerticalBarSlot
      active={active}
      navigation={navigation}
      bottomGroups={bottomGroups}
      toolbarStyle={toolbarStyle}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create({
  hidden: {
    display: "none",
  },
  column: {
    position: "absolute",
    alignItems: "center",
    overflow: "visible",
  },
  topSlot: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    alignItems: "center",
  },
  bottomSlot: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    alignItems: "center",
  },
});
