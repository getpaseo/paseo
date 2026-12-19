import type { ReactNode } from "react";
import { View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import { DIALOG_FADE_MS } from "./presence";

export { DIALOG_FADE_MS, useIsDialogPresent } from "./presence";

const ENTER_ANIMATION_NAME = "paseo-modal-enter";

// A CSS animation runs from the overlay's first paint, so a dialog that opens on its own, like
// first-run setup, never pops in. With reduced motion the keyframes are never defined, so the card
// appears at once.
function ensureEnterKeyframes() {
  if (typeof document === "undefined") return;
  if (document.getElementById(ENTER_ANIMATION_NAME)) return;
  const style = document.createElement("style");
  style.id = ENTER_ANIMATION_NAME;
  style.textContent = `@media (prefers-reduced-motion: no-preference) { @keyframes ${ENTER_ANIMATION_NAME} { from { opacity: 0; } to { opacity: 1; } } }`;
  document.head.appendChild(style);
}
ensureEnterKeyframes();

// The CSS animation props are not part of ViewStyle without the generated expo-env.d.ts.
const ENTER_STYLE = {
  animationName: ENTER_ANIMATION_NAME,
  animationDuration: `${DIALOG_FADE_MS}ms`,
  animationTimingFunction: "ease-out",
} as unknown as ViewStyle;

const EXIT_TRANSITION = {
  transitionDuration: `${DIALOG_FADE_MS}ms`,
  transitionProperty: "opacity",
  transitionTimingFunction: "ease",
} as unknown as ViewStyle;

/**
 * The dialog's dimmed layer, card included. The whole layer fades in on its first frame and out
 * when `closing`, so the backdrop and the card move together and the card never fades twice.
 */
export function DialogFadeOverlay({
  closing,
  style,
  testID,
  children,
}: {
  closing: boolean;
  style: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <View
      style={[style, ENTER_STYLE, EXIT_TRANSITION, { opacity: closing ? 0 : 1 }]}
      testID={testID}
    >
      {children}
    </View>
  );
}
