import { createContext, useContext } from "react";
import type { View } from "react-native";
import type { SettingsDetailRowProps } from "./detail-row";
import { SettingsRowHeader, type SettingsRowHandle } from "./row-header";

/** Where a list hears which of its rows is selected, to bring it on screen. */
export const SelectedRowContext = createContext<((row: View | null) => void) | null>(null);

/** The ref for a list row's container, so the list can find the selected one. */
export function useSelectedRowRef(selected: boolean) {
  const reportRow = useContext(SelectedRowContext);
  return selected ? (reportRow ?? undefined) : undefined;
}

export interface SettingsItemRowProps extends SettingsDetailRowProps {
  /** This row's page is the one open beside the list. */
  selected: boolean;
  /** A grip to drag the row by, in a list the user can reorder. */
  handle?: SettingsRowHandle;
}

/**
 * A row of a list whose items open beside it, inside `SettingsListAndItem`. The list column is
 * narrow, so each text line is one line with an ellipsis and a row is as tall there as alone.
 */
export function SettingsItemRow(props: SettingsItemRowProps) {
  const ref = useSelectedRowRef(props.selected);
  return <SettingsRowHeader {...props} ref={ref} oneLine />;
}
