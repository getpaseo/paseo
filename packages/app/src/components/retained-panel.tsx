import React, { createContext, memo, type ReactNode, use, useState } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";

const RetainedPanelActiveContext = createContext(true);
const RetainedPanelKeepsContentContext = createContext(true);

/**
 * Whether the enclosing retained panels are on screen. A control with nothing to take down passes
 * `subscribe: false`: it reads `true` and does not re-render when a panel is shown or hidden.
 */
export function useRetainedPanelActive({
  subscribe = true,
}: { subscribe?: boolean } = {}): boolean {
  return subscribe ? use(RetainedPanelActiveContext) : true;
}

/**
 * Whether to mount content too expensive to keep behind every retained panel. It mounts once its
 * panels are active, and unmounts when one of them goes inactive without `keepsContent`.
 */
export function useRetainedPanelContentMounted(): boolean {
  const active = useRetainedPanelActive();
  const keepsContent = use(RetainedPanelKeepsContentContext);
  const [wasMounted, setWasMounted] = useState(active);
  const mounted = active || (keepsContent && wasMounted);
  if (mounted !== wasMounted) {
    setWasMounted(mounted);
  }
  return mounted;
}

interface RetainedPanelProps {
  active: boolean;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

interface RetainedPanelActivityProps {
  active: boolean;
  /** The panel reopens in place, so expensive content stays mounted while it is inactive. */
  keepsContent?: boolean;
  children: ReactNode;
}

export function RetainedPanelActivity({
  active,
  keepsContent = false,
  children,
}: RetainedPanelActivityProps) {
  const parentActive = useRetainedPanelActive();
  const parentKeepsContent = use(RetainedPanelKeepsContentContext);
  return (
    <RetainedPanelActiveContext value={parentActive && active}>
      <RetainedPanelKeepsContentContext value={parentKeepsContent && (active || keepsContent)}>
        {children}
      </RetainedPanelKeepsContentContext>
    </RetainedPanelActiveContext>
  );
}

/**
 * Keeps expensive panel state mounted without letting an inactive panel render
 * on screen. The stable, non-collapsible native root is intentional: retained
 * panels must not detach or reparent their native descendants when visibility
 * changes.
 */
export const RetainedPanel = memo(function RetainedPanel({
  active,
  children,
  style,
  testID,
}: RetainedPanelProps) {
  const visibleStyle = StyleSheet.compose<ViewStyle, ViewStyle, ViewStyle>(styles.root, style);
  const panelStyle = active
    ? visibleStyle
    : StyleSheet.compose<ViewStyle, ViewStyle, ViewStyle>(visibleStyle, styles.hidden);

  return (
    <RetainedPanelActivity active={active}>
      <View
        collapsable={false}
        pointerEvents={active ? "auto" : "none"}
        style={panelStyle}
        testID={testID}
      >
        {children}
      </View>
    </RetainedPanelActivity>
  );
});

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  hidden: {
    display: "none",
  },
});
