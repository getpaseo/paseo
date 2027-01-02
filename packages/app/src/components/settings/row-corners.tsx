import { createContext, useContext, useMemo, type ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import { SETTINGS_CARD_BORDER_WIDTH } from "@/styles/settings";

interface RowCorners {
  top: boolean;
  bottom: boolean;
}

const RowCornersContext = createContext<RowCorners>({ top: false, bottom: false });

/** The rows of a frame of their own, which its first and last rows touch the corners of. */
export function CardCorners({ children }: { children: ReactNode }) {
  return <RowCornersContext.Provider value={ALL_CORNERS}>{children}</RowCornersContext.Provider>;
}

/** One row of a list of rows: it touches the corners the list touches at that end. */
export function RowCornersSlot({
  first,
  last,
  children,
}: {
  first: boolean;
  last: boolean;
  children: ReactNode;
}) {
  const { top, bottom } = useContext(RowCornersContext);
  const corners = useMemo(
    () => ({ top: top && first, bottom: bottom && last }),
    [bottom, first, last, top],
  );
  return <RowCornersContext.Provider value={corners}>{children}</RowCornersContext.Provider>;
}

/** Rounds a row's press target where it meets the card's corner, so its focus ring is not cut off. */
export function useRowCornerStyle({ rowsBelow = false }: { rowsBelow?: boolean } = {}) {
  const { top, bottom } = useContext(RowCornersContext);
  return useMemo(
    () => [top && styles.top, bottom && !rowsBelow && styles.bottom],
    [bottom, rowsBelow, top],
  );
}

const ALL_CORNERS: RowCorners = { top: true, bottom: true };

const styles = StyleSheet.create((theme) => {
  // Inside the card's border, which takes the outer edge of the radius.
  const radius = theme.borderRadius.lg - SETTINGS_CARD_BORDER_WIDTH;
  return {
    top: { borderTopLeftRadius: radius, borderTopRightRadius: radius },
    bottom: { borderBottomLeftRadius: radius, borderBottomRightRadius: radius },
  };
});
