import React from "react";
import { StyleSheet, View } from "react-native";
import RNCMaskedView from "../masked-view/src/RNCMaskedViewNativeComponent";

// Backed by rn-gpui's native `maskChildren: true` host component (BlendMode::DestinationIn):
// the first child paints the alpha mask, and remaining children show only where it covers.
export default function MaskedView({
  maskElement,
  children,
  androidRenderingMode: _androidRenderingMode,
  ...otherViewProps
}) {
  if (!React.isValidElement(maskElement)) {
    return React.createElement(View, otherViewProps, children);
  }
  return React.createElement(
    RNCMaskedView,
    otherViewProps,
    React.createElement(
      View,
      { pointerEvents: "none", style: StyleSheet.absoluteFill },
      maskElement,
    ),
    children,
  );
}
