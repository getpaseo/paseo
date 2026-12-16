import { useMemo } from "react";
import { View } from "react-native";

const CLIP_STYLE = { overflow: "hidden" };

// GPUI has no native RNCMaskedView component; render children in an
// overflow-clipped container so splash and shimmer views never throw on lookup.
export default function MaskedView({ style, maskElement: _maskElement, children, ...props }) {
  const containerStyle = useMemo(() => (style ? [CLIP_STYLE, style] : CLIP_STYLE), [style]);
  return (
    <View style={containerStyle} {...props}>
      {children}
    </View>
  );
}
