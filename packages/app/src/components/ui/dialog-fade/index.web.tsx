import { StyleSheet, View } from "react-native";
import type { ViewStyle } from "react-native";
import { DIALOG_FADE_MS } from "./presence";
import type { DialogFadeOverlayProps } from "./types";

export { DIALOG_FADE_MS, useDialogLifetime } from "./presence";
export type { DialogLifetime } from "./presence";
export type { DialogFadeOverlayProps } from "./types";

const ENTER_ANIMATION_NAME = "paseo-modal-enter";

// A CSS animation runs from the first paint, so a dialog that opens on its own, like first-run
// setup, never pops in. It has no `to`, so it ends on whatever opacity the element has: a layer
// that is hidden stays hidden when the animation applies. With reduced motion the keyframes are
// never defined, so the dialog appears at once.
function ensureEnterKeyframes() {
  if (typeof document === "undefined") return;
  if (document.getElementById(ENTER_ANIMATION_NAME)) return;
  const style = document.createElement("style");
  style.id = ENTER_ANIMATION_NAME;
  style.textContent = `@media (prefers-reduced-motion: no-preference) { @keyframes ${ENTER_ANIMATION_NAME} { from { opacity: 0; } } }`;
  document.head.appendChild(style);
}
ensureEnterKeyframes();

// The CSS animation props are not part of ViewStyle without the generated expo-env.d.ts.
const ENTER_STYLE = {
  animationName: ENTER_ANIMATION_NAME,
  animationDuration: `${DIALOG_FADE_MS}ms`,
  animationTimingFunction: "ease-out",
} as unknown as ViewStyle;

const FADE_TRANSITION = {
  transitionDuration: `${DIALOG_FADE_MS}ms`,
  transitionProperty: "opacity",
  transitionTimingFunction: "ease",
} as unknown as ViewStyle;

const NO_TRANSITION = { transitionDuration: "0ms" } as unknown as ViewStyle;

const NO_INPUT = { pointerEvents: "none" } as const;
const NOT_RENDERED = { display: "none" } as const;

/**
 * A dialog that fades. The card layer fades in on its first frame and out when `closing`, and the
 * dim fades as its `dim` says.
 */
export function DialogFadeOverlay({
  closing,
  inert,
  dim,
  backdropColor,
  style,
  layerStyle,
  testID,
  children,
}: DialogFadeOverlayProps) {
  return (
    <View style={[style, inert && NO_INPUT]} testID={testID}>
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: backdropColor, opacity: dim.shown ? 1 : 0 },
          ENTER_STYLE,
          dim.animated ? FADE_TRANSITION : NO_TRANSITION,
        ]}
        testID={testID ? `${testID}-backdrop` : undefined}
      />
      <View
        style={[
          layerStyle,
          ENTER_STYLE,
          FADE_TRANSITION,
          { opacity: closing ? 0 : 1 },
          inert && NOT_RENDERED,
        ]}
        testID={testID ? `${testID}-layer` : undefined}
      >
        {children}
      </View>
    </View>
  );
}
