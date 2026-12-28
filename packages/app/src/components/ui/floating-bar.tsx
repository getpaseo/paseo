import type { ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { EdgeFade, type EdgeFadeBackdrop } from "@/components/ui/edge-fade";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP, FLOATING_RAIL } from "./floating-control";
import { getPillMaterial } from "./pill-surface";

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
export function floatingBarClearance(
  bottomInset: number,
  contentHeight: number,
  scrimOverhang: number = SCRIM_OVERHANG,
): number {
  return floatingBarTop(bottomInset, contentHeight) + scrimOverhang;
}

/**
 * Controls floating over the bottom of a scrolling list. On solid-pill platforms this sits over a
 * light scrim that starts at the screen's bottom edge; on iOS Liquid Glass the scrim is omitted so
 * glass pills refract scrolling rows cleanly without washing them out. The list reserves
 * `floatingBarClearance` at its end. To ride the keyboard, put the bar and its list in one
 * `KeyboardTranslateView`; the bar then keeps the same gap above it.
 */
export function FloatingBar({
  bottomInset,
  contentHeight,
  scrimOverhang = SCRIM_OVERHANG,
  backdrop,
  children,
  testID,
}: {
  /** The space below the bar's gap that it never covers, such as the bottom safe area. */
  bottomInset: number;
  /** The height of what the bar holds. */
  contentHeight: number;
  /** How far the scrim reaches above the bar's top; defaults to `SCRIM_OVERHANG`. */
  scrimOverhang?: number;
  /** The surface behind the list, which the scrim fades to. */
  backdrop: EdgeFadeBackdrop;
  children: ReactNode;
  testID?: string;
}) {
  const layerStyle = styles.layer(floatingBarClearance(bottomInset, contentHeight, scrimOverhang));
  const contentStyle = styles.content(bottomInset + FLOATING_GAP);
  const showScrim = getPillMaterial() !== "glass";
  return (
    <View style={layerStyle} pointerEvents="box-none" testID={testID}>
      {showScrim ? (
        <View style={styles.scrim} pointerEvents="none">
          <EdgeFade
            edge="bottom"
            solidFraction={SCRIM_SOLID_FRACTION}
            backdrop={backdrop}
            style={styles.fill}
            testID={testID ? `${testID}-scrim` : undefined}
          />
        </View>
      ) : null}
      <View style={contentStyle} pointerEvents="box-none">
        {children}
      </View>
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
