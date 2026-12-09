import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { EdgeFade, type EdgeFadeBackdrop } from "@/components/ui/edge-fade";
import { KeyboardTranslateView } from "@/keyboard/shift";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP, FLOATING_RAIL } from "./floating-control";

/** How far the scrim reaches above the bar's top, so rows dissolve before they reach it. */
const SCRIM_OVERHANG = FLOATING_CONTROL_SIZE;
/** Share of the scrim, from the screen's bottom edge, at its peak. */
const SCRIM_SOLID_FRACTION = 0.3;
/** The scrim's peak: rows stay readable through it, dimmed. */
const SCRIM_OPACITY = 0.7;

/** The bar's top, measured up from the screen's bottom edge, with the keyboard closed. */
export function floatingBarTop(bottomInset: number, contentHeight: number): number {
  return bottomInset + FLOATING_GAP + contentHeight;
}

/**
 * The room a list leaves at its end under a floating bar: up to the scrim's top, so its last row
 * scrolls clear of the bar and the scrim.
 */
export function floatingBarClearance(bottomInset: number, contentHeight: number): number {
  return floatingBarTop(bottomInset, contentHeight) + SCRIM_OVERHANG;
}

/**
 * Controls floating over the bottom of a scrolling list, over a light scrim that starts at the
 * screen's bottom edge. The list reserves `floatingBarClearance` at its end. A bar that rides the
 * keyboard keeps the same gap above it.
 */
export function FloatingBar({
  bottomInset,
  contentHeight,
  backdrop,
  ridesKeyboard = false,
  children,
  testID,
}: {
  /** The space below the bar's gap that it never covers, such as the bottom safe area. */
  bottomInset: number;
  /** The height of what the bar holds. */
  contentHeight: number;
  /** The surface behind the list, which the scrim fades to. */
  backdrop: EdgeFadeBackdrop;
  ridesKeyboard?: boolean;
  children: ReactNode;
  testID?: string;
}) {
  const layerStyle = styles.layer(floatingBarClearance(bottomInset, contentHeight));
  const contentStyle = styles.content(bottomInset + FLOATING_GAP);
  const layer = (
    <>
      <View style={styles.scrim} pointerEvents="none">
        <EdgeFade
          edge="bottom"
          solidFraction={SCRIM_SOLID_FRACTION}
          backdrop={backdrop}
          style={styles.fill}
          testID={testID ? `${testID}-scrim` : undefined}
        />
      </View>
      <View style={contentStyle} pointerEvents="box-none">
        {children}
      </View>
    </>
  );
  if (ridesKeyboard) {
    return (
      <KeyboardTranslateView style={layerStyle} pointerEvents="box-none" testID={testID}>
        {layer}
      </KeyboardTranslateView>
    );
  }
  return (
    <View style={layerStyle} pointerEvents="box-none" testID={testID}>
      {layer}
    </View>
  );
}

/** A row of floating controls on the side rails, a floating gap apart. */
export function FloatingBarRow({ children }: { children: ReactNode }) {
  return (
    <View style={styles.row} pointerEvents="box-none">
      {children}
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  layer: (height: number) => ({
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height,
  }),
  scrim: {
    ...StyleSheet.absoluteFill,
    opacity: SCRIM_OPACITY,
  },
  fill: {
    ...StyleSheet.absoluteFill,
  },
  content: (bottom: number) => ({
    position: "absolute",
    left: 0,
    right: 0,
    bottom,
    gap: FLOATING_GAP,
  }),
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: FLOATING_GAP,
    paddingHorizontal: FLOATING_RAIL,
  },
}));
