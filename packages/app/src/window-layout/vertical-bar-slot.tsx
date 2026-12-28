import { Portal, PortalHost } from "@gorhom/portal";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { FLOATING_GAP } from "@/components/ui/floating-control";
import {
  hasRenderableChild,
  ToolbarCapsule,
  ToolbarChrome,
  ToolbarPill,
  ToolbarPillGroup,
  type ToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { RawKeyboardTranslateView, useRawKeyboardHeightState } from "@/keyboard/shift";
import { useIsCompactViewport } from "@/shell-layout/viewport-context";
import { useWindowLayout } from "./context";
import {
  fitVerticalBarGroups,
  resolveAvailableBarHeight,
  resolveBarUse,
  resolveVerticalBarColumn,
  type VerticalBarGroupSpec,
  type VerticalBarOverflowTrigger,
  type VerticalBarRegion,
  type VerticalBarTriggerItem,
  type VerticalBarUse,
} from "./vertical-bar-model";

const VERTICAL_BAR_HOST = "vertical-bar-slot";
const EMPTY_OVERFLOW: readonly VerticalBarOverflowTrigger<ReactNode>[] = [];

/** Resolves vertical bar ownership for a shell region without leaking raw window geometry. */
export function useVerticalBarUse(region: VerticalBarRegion = "center"): VerticalBarUse {
  const layout = useWindowLayout();
  const isCompact = useIsCompactViewport();
  if (!layout) return "nothing";
  return resolveBarUse({ viewport: layout, canDockSidebars: !isCompact }, region);
}

/** Direction pointing inward from an active vertical bar into `contentArea`, or `null` without one. */
export function useVerticalBarInwardDirection(): "left" | "right" | null {
  const layout = useWindowLayout();
  if (!layout || layout.verticalBarEdge === "none" || !layout.verticalBar) return null;
  return layout.verticalBarEdge === "leading" ? "right" : "left";
}

const VerticalBarOverflowContext =
  createContext<readonly VerticalBarOverflowTrigger<ReactNode>[]>(EMPTY_OVERFLOW);

/**
 * Reads the triggers that overflowed the enclosing `VerticalBarSlot`'s single layout fit so a
 * More menu inside the bar renders the exact dropped `overflowMenuItem` entries without repeating
 * the fit. Returns an empty array outside a `VerticalBarSlot`.
 */
export function useVerticalBarOverflow(): readonly VerticalBarOverflowTrigger<ReactNode>[] {
  return useContext(VerticalBarOverflowContext);
}

/** Window-root portal host for `VerticalBarSlot`. Mount before overlays so overlays sit above it. */
export function VerticalBarSlotHost() {
  return <PortalHost name={VERTICAL_BAR_HOST} />;
}

export interface VerticalBarSlotProps {
  active: boolean;
  navigation?: ReactNode;
  bottomGroups: readonly VerticalBarGroupSpec<ReactNode>[];
  keyboardGap?: number;
  toolbarStyle?: ToolbarStyle;
  testID?: string;
}

/** Filters bar groups down to those with at least one rendered React trigger node. */
export function filterPresentVerticalBarGroups(
  bottomGroups: readonly VerticalBarGroupSpec<ReactNode>[],
): readonly VerticalBarGroupSpec<ReactNode>[] {
  let present: VerticalBarGroupSpec<ReactNode>[] | null = null;
  for (let i = 0; i < bottomGroups.length; i++) {
    const group = bottomGroups[i];
    let filteredTriggers: VerticalBarTriggerItem<ReactNode>[] | null = null;
    for (let j = 0; j < group.triggers.length; j++) {
      const trigger = group.triggers[j];
      if (!hasRenderableChild(trigger.node)) {
        if (filteredTriggers === null) {
          filteredTriggers = group.triggers.slice(0, j);
        }
      } else if (filteredTriggers !== null) {
        filteredTriggers.push(trigger);
      }
    }
    const resolvedTriggers = filteredTriggers ?? group.triggers;
    if (resolvedTriggers.length === 0) {
      if (present === null) present = bottomGroups.slice(0, i);
      continue;
    }
    const resolvedGroup =
      filteredTriggers === null ? group : { ...group, triggers: resolvedTriggers };
    if (present !== null) {
      present.push(resolvedGroup);
    } else if (resolvedGroup !== group) {
      present = bottomGroups.slice(0, i);
      present.push(resolvedGroup);
    }
  }
  return present ?? bottomGroups;
}

function VerticalBarGroupView({ group }: { group: VerticalBarGroupSpec<ReactNode> }) {
  const items = group.triggers.map((trigger) => (
    <View key={trigger.id} pointerEvents="box-none">
      {trigger.node}
    </View>
  ));
  if (group.chrome === "standalone") {
    return (
      <View style={styles.standaloneGroup} pointerEvents="box-none">
        {items}
      </View>
    );
  }
  return <ToolbarCapsule orientation="vertical">{items}</ToolbarCapsule>;
}

function VerticalBarBottomGroups({
  active,
  bottomClearance,
  keyboardGap,
  groups,
}: {
  active: boolean;
  bottomClearance: number;
  keyboardGap: number;
  groups: readonly VerticalBarGroupSpec<ReactNode>[];
}) {
  return (
    <RawKeyboardTranslateView
      enabled={active}
      bottomClearance={bottomClearance}
      keyboardGap={keyboardGap}
      style={styles.bottomTranslate}
      pointerEvents="box-none"
      testID="vertical-bar-bottom-groups"
    >
      <ToolbarPillGroup orientation="vertical" pointerEvents="box-none">
        {groups.map((group) => (
          <VerticalBarGroupView key={group.id} group={group} />
        ))}
      </ToolbarPillGroup>
    </RawKeyboardTranslateView>
  );
}

/**
 * Composable vertical bar slot supporting leading/trailing edges, 48pt unclipped centering,
 * raw UI-thread keyboard lift, and single-pass overflow fitting shared with nested More menus.
 */
export function VerticalBarSlot({
  active,
  navigation,
  bottomGroups,
  keyboardGap = 0,
  toolbarStyle,
  testID = "vertical-bar-slot",
}: VerticalBarSlotProps) {
  const layout = useWindowLayout();
  const { reserved: reservedRawKeyboardHeight } = useRawKeyboardHeightState();
  const hasNavigation = hasRenderableChild(navigation);

  const column = useMemo(() => {
    if (!layout || layout.verticalBarEdge === "none" || !layout.verticalBar) return null;
    return resolveVerticalBarColumn(layout.verticalBar, layout.bounds.height);
  }, [layout]);

  const fitted = useMemo(() => {
    if (!layout || layout.verticalBarEdge === "none" || !layout.verticalBar) {
      return { visibleGroups: [], overflowedTriggers: EMPTY_OVERFLOW };
    }
    const availableHeight = resolveAvailableBarHeight({
      verticalBar: layout.verticalBar,
      windowHeight: layout.bounds.height,
      rawKeyboardHeight: reservedRawKeyboardHeight,
      keyboardGap,
    });
    return fitVerticalBarGroups(
      filterPresentVerticalBarGroups(bottomGroups),
      availableHeight,
      hasNavigation,
    );
  }, [bottomGroups, hasNavigation, keyboardGap, layout, reservedRawKeyboardHeight]);

  const columnStyle = useMemo(
    () =>
      column
        ? [
            styles.column,
            { left: column.left, top: column.top, width: column.width, height: column.height },
            !active && styles.hidden,
          ]
        : null,
    [active, column],
  );

  if (!column || !columnStyle) return null;

  return (
    <Portal hostName={VERTICAL_BAR_HOST}>
      <View
        testID={testID}
        dataSet={WINDOW_OVERLAY_HOST_DATASET}
        style={columnStyle}
        pointerEvents="box-none"
      >
        <RetainedPanelActivity active={active}>
          <VerticalBarOverflowContext.Provider value={fitted.overflowedTriggers}>
            <ToolbarChrome toolbarStyle={toolbarStyle}>
              {hasNavigation ? (
                <ToolbarPill testID="vertical-bar-navigation">{navigation}</ToolbarPill>
              ) : null}
              {fitted.visibleGroups.length > 0 ? (
                <VerticalBarBottomGroups
                  active={active}
                  bottomClearance={column.bottomClearance}
                  keyboardGap={keyboardGap}
                  groups={fitted.visibleGroups}
                />
              ) : null}
            </ToolbarChrome>
          </VerticalBarOverflowContext.Provider>
        </RetainedPanelActivity>
      </View>
    </Portal>
  );
}

const styles = StyleSheet.create({
  hidden: { display: "none" },
  column: {
    position: "absolute",
    flexDirection: "column",
    alignItems: "center",
    overflow: "visible",
  },
  bottomTranslate: { marginTop: "auto", alignItems: "center" },
  standaloneGroup: { flexDirection: "column", alignItems: "center", gap: FLOATING_GAP },
});
