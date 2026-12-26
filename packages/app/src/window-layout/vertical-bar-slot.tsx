import { Portal, PortalHost } from "@gorhom/portal";
import { Children, isValidElement, useMemo, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { FLOATING_GAP } from "@/components/ui/floating-control";
import {
  ToolbarCapsule,
  ToolbarChrome,
  ToolbarPill,
  ToolbarPillGroup,
  type ToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { RawKeyboardTranslateView, useTargetRawKeyboardHeight } from "@/keyboard/shift";
import { useWindowLayout } from "./context";
import {
  fitVerticalBarGroups,
  resolveAvailableBarHeight,
  resolveVerticalBarColumn,
  type VerticalBarGroupSpec,
  type VerticalBarTriggerItem,
} from "./vertical-bar-model";

const VERTICAL_BAR_HOST = "vertical-bar-slot";

/** Window-root portal host for `VerticalBarSlot`. Mount before overlays so overlays sit above it. */
export function VerticalBarSlotHost() {
  return <PortalHost name={VERTICAL_BAR_HOST} />;
}

/** Usable height inside the active vertical bar above the software keyboard, or `null` without a bar. */
export function useVerticalBarAvailableHeight(keyboardGap = 0): number | null {
  const layout = useWindowLayout();
  const targetRawKeyboardHeight = useTargetRawKeyboardHeight();
  if (!layout || layout.verticalBarEdge === "none" || !layout.verticalBar) return null;
  return resolveAvailableBarHeight({
    verticalBar: layout.verticalBar,
    windowHeight: layout.bounds.height,
    rawKeyboardHeight: targetRawKeyboardHeight,
    keyboardGap,
  });
}

export type VerticalBarSlotBottomGroup = readonly ReactNode[] | VerticalBarGroupSpec<ReactNode>;

export interface VerticalBarSlotProps {
  active: boolean;
  navigation?: ReactNode;
  bottomGroups: readonly VerticalBarSlotBottomGroup[];
  keyboardGap?: number;
  toolbarStyle?: ToolbarStyle;
  testID?: string;
}

function isGroupSpec(group: VerticalBarSlotBottomGroup): group is VerticalBarGroupSpec<ReactNode> {
  return !Array.isArray(group);
}

function normalizeBottomGroups(
  bottomGroups: readonly VerticalBarSlotBottomGroup[],
): VerticalBarGroupSpec<ReactNode>[] {
  const normalized: VerticalBarGroupSpec<ReactNode>[] = [];
  for (let groupIndex = 0; groupIndex < bottomGroups.length; groupIndex += 1) {
    const entry = bottomGroups[groupIndex];
    if (isGroupSpec(entry)) {
      const triggers = entry.triggers.filter((t) => Children.toArray(t.node).length > 0);
      if (triggers.length > 0) normalized.push({ ...entry, triggers });
      continue;
    }
    const nodes = Children.toArray(entry);
    if (nodes.length === 0) continue;
    const triggers: VerticalBarTriggerItem<ReactNode>[] = nodes.map((node, nodeIndex) => {
      const key =
        isValidElement(node) && node.key !== null ? String(node.key) : `node-${nodeIndex}`;
      return { id: `g${groupIndex}-${key}`, node };
    });
    normalized.push({ id: `group-${groupIndex}`, chrome: "capsule", triggers });
  }
  return normalized;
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

/** Composable vertical bar slot supporting leading/trailing edges, 48pt centering, and raw keyboard lift. */
export function VerticalBarSlot({
  active,
  navigation,
  bottomGroups,
  keyboardGap = 0,
  toolbarStyle,
  testID = "vertical-bar-slot",
}: VerticalBarSlotProps) {
  const layout = useWindowLayout();
  const targetRawKeyboardHeight = useTargetRawKeyboardHeight();
  const hasNavigation = Children.toArray(navigation).length > 0;

  const column = useMemo(() => {
    if (!layout || layout.verticalBarEdge === "none" || !layout.verticalBar) return null;
    return resolveVerticalBarColumn(layout.verticalBar, layout.bounds.height);
  }, [layout]);

  const visibleGroups = useMemo(() => {
    if (!layout || layout.verticalBarEdge === "none" || !layout.verticalBar) return [];
    const availableHeight = resolveAvailableBarHeight({
      verticalBar: layout.verticalBar,
      windowHeight: layout.bounds.height,
      rawKeyboardHeight: targetRawKeyboardHeight,
      keyboardGap,
    });
    return fitVerticalBarGroups(normalizeBottomGroups(bottomGroups), availableHeight, hasNavigation)
      .visibleGroups;
  }, [bottomGroups, hasNavigation, keyboardGap, layout, targetRawKeyboardHeight]);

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
          <ToolbarChrome toolbarStyle={toolbarStyle}>
            {hasNavigation ? (
              <ToolbarPill testID="vertical-bar-navigation">{navigation}</ToolbarPill>
            ) : null}
            {visibleGroups.length > 0 ? (
              <RawKeyboardTranslateView
                enabled={active}
                bottomClearance={column.bottomClearance}
                keyboardGap={keyboardGap}
                style={styles.bottomTranslate}
                pointerEvents="box-none"
                testID="vertical-bar-bottom-groups"
              >
                <ToolbarPillGroup orientation="vertical" pointerEvents="box-none">
                  {visibleGroups.map((group) => (
                    <VerticalBarGroupView key={group.id} group={group} />
                  ))}
                </ToolbarPillGroup>
              </RawKeyboardTranslateView>
            ) : null}
          </ToolbarChrome>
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
