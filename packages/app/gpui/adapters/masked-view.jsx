import { View } from "react-native";

// GPUI has no native RNCMaskedView component; render children in an
// overflow-clipped container so splash and shimmer views never throw on lookup.
export default function MaskedView({ style, maskElement: _maskElement, children, ...props }) {
  return (
    <View style={[{ overflow: "hidden" }, style]} {...props}>
      {children}
    </View>
  );
}
