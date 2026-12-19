import { View } from "react-native";
import type { ReactNode } from "react";
import type { StyleProp, ViewStyle } from "react-native";
import { StyleSheet } from "react-native";
import { useDialogDim } from "./backdrop";
import { DIALOG_FADE_MS } from "./presence";

export { DIALOG_FADE_MS, useIsDialogPresent } from "./presence";

const ENTER_ANIMATION_NAME = "paseo-modal-enter";

// A CSS animation runs from the first paint, so a dialog that opens on its own, like first-run
// setup, never pops in. With reduced motion the keyframes are never defined, so the dialog appears
// at once.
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

const NO_ENTER_STYLE = { animationName: "none" } as unknown as ViewStyle;

const EXIT_TRANSITION = {
  transitionDuration: `${DIALOG_FADE_MS}ms`,
  transitionProperty: "opacity",
  transitionTimingFunction: "ease",
} as unknown as ViewStyle;

const NO_TRANSITION = { transitionDuration: "0ms" } as unknown as ViewStyle;

/**
 * A dialog that fades. The card layer fades in on its first frame and out when `closing`. The dim
 * behind it fades with it when the dialog is alone and never doubles up when dialogs stack; see
 * `useDialogDim`.
 */
export function DialogFadeOverlay({
  closing,
  backdropColor,
  style,
  layerStyle,
  testID,
  children,
}: {
  closing: boolean;
  backdropColor: string;
  /** The root, which holds the dim and the layer. */
  style: StyleProp<ViewStyle>;
  /** The layer that holds the dialog and fades with it. */
  layerStyle: StyleProp<ViewStyle>;
  testID?: string;
  children: ReactNode;
}) {
  const dim = useDialogDim({ closing });
  return (
    <View style={style} testID={testID}>
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: backdropColor, opacity: dim.shown ? 1 : 0 },
          EXIT_TRANSITION,
          dim.animated ? ENTER_STYLE : [NO_ENTER_STYLE, NO_TRANSITION],
        ]}
        testID={testID ? `${testID}-backdrop` : undefined}
      />
      <View style={[layerStyle, ENTER_STYLE, EXIT_TRANSITION, { opacity: closing ? 0 : 1 }]}>
        {children}
      </View>
    </View>
  );
}
