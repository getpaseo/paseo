import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { StyleProp, TextStyle, ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  CONTROL_HEIGHTS,
  mapLayout,
  SWITCH_HEIGHT,
  TOUCH_TARGET,
  type ControlSize,
} from "@/components/ui/control-geometry";
import { menuRowContentInset } from "@/components/ui/menu";

// The container decides how its rows lay out; a row never knows on its own where it is.
//
// - card: the rows of a settings card.
// - nested: rows revealed under a collapsible row belong to it, so they sit one step smaller than
//   the rows of the card: tighter padding, smaller text, smaller controls.
// - menu: rows that share a menu surface with menu rows put their labels on the menu's label rail.
// - list: rows that share a sheet with list rows, such as radio choices and section headers, take
//   the list row's height so every row in the sheet lines up.
type RowPlacement = "card" | "nested" | "menu" | "list";

const RowPlacementContext = createContext<RowPlacement>("card");

export function NestedSettingsRows({ children }: { children: ReactNode }) {
  return <RowPlacementContext.Provider value="nested">{children}</RowPlacementContext.Provider>;
}

/** Settings rows rendered in a menu surface, alongside menu rows. */
export function MenuSettingsRows({ children }: { children: ReactNode }) {
  return <RowPlacementContext.Provider value="menu">{children}</RowPlacementContext.Provider>;
}

/** Settings rows rendered in a sheet of list rows, such as Agent settings. */
export function ListSettingsRows({ children }: { children: ReactNode }) {
  return <RowPlacementContext.Provider value="list">{children}</RowPlacementContext.Provider>;
}

export interface SettingsRowLayout {
  row: StyleProp<ViewStyle>;
  title: StyleProp<TextStyle>;
  hint: StyleProp<TextStyle>;
  /** The size of the controls in the row's trailing slot. */
  controlSize: ControlSize;
}

function layoutFor(placement: RowPlacement): SettingsRowLayout {
  switch (placement) {
    case "nested":
      return {
        row: [styles.baseRow, styles.nestedRow],
        title: [styles.rowTitle, styles.nestedText],
        hint: [styles.rowHint, styles.nestedText],
        controlSize: "sm",
      };
    case "menu":
      return {
        row: [styles.baseRow, styles.menuRow],
        title: styles.rowTitle,
        hint: styles.rowHint,
        controlSize: "md",
      };
    case "list":
      return {
        row: [styles.baseRow, styles.listRow],
        title: styles.rowTitle,
        hint: styles.rowHint,
        controlSize: "md",
      };
    case "card":
      return {
        row: styles.baseRow,
        title: styles.rowTitle,
        hint: styles.rowHint,
        controlSize: "md",
      };
  }
}

/** How a row lays out where it is rendered: in a card, nested under a collapsible row, or in a menu. */
export function useSettingsRowLayout(): SettingsRowLayout {
  const placement = useContext(RowPlacementContext);
  return useMemo(() => layoutFor(placement), [placement]);
}

const styles = StyleSheet.create((theme) => ({
  baseRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: theme.spacing[4],
    paddingHorizontal: theme.spacing[4],
    // As tall as a row holding a switch, so rows with and without one line up.
    minHeight: mapLayout(SWITCH_HEIGHT, (height) => height + theme.spacing[4] * 2),
  },
  rowTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  rowHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  // Every nested row is as tall as one holding an `sm` control, so rows with and without a
  // trailing button line up.
  nestedRow: {
    paddingVertical: theme.spacing[2],
    minHeight: mapLayout(CONTROL_HEIGHTS.sm, (height) => height + theme.spacing[2] * 2),
  },
  // A list row is a touch target tall on every input; a switch still fits inside its padding.
  listRow: {
    paddingVertical: theme.spacing[2],
    minHeight: TOUCH_TARGET,
  },
  nestedText: {
    fontSize: theme.fontSize.sm,
  },
  menuRow: {
    paddingHorizontal: menuRowContentInset(theme),
  },
}));
