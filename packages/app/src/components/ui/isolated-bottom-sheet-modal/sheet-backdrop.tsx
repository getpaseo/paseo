import { BottomSheetBackdrop, type BottomSheetBackdropProps } from "@gorhom/bottom-sheet";
import { Pressable, StyleSheet, View } from "react-native";

/**
 * What a backdrop tap does. `dismiss` takes the top modal off the stack and unmounts it; `close`
 * only slides this sheet down, so a sheet that keeps its content through a close can veto it.
 */
export type SheetBackdropPress = "dismiss" | "close" | "none";

export function SheetBackdrop({
  pressBehavior,
  onPress,
  ...props
}: BottomSheetBackdropProps & {
  opacity?: number;
  pressBehavior: SheetBackdropPress;
  onPress?: () => void;
}) {
  if (pressBehavior === "none" && onPress) {
    return (
      <View style={StyleSheet.absoluteFill}>
        <BottomSheetBackdrop
          {...props}
          appearsOnIndex={0}
          disappearsOnIndex={-1}
          pressBehavior="none"
          accessible={false}
          accessibilityRole={null}
          accessibilityLabel={null}
        />
        <Pressable accessibilityRole="button" onPress={onPress} style={StyleSheet.absoluteFill} />
      </View>
    );
  }
  // Gorhom's native backdrop closes its own sheet, which here is always the top one.
  return (
    <BottomSheetBackdrop
      {...props}
      appearsOnIndex={0}
      disappearsOnIndex={-1}
      pressBehavior={pressBehavior === "none" ? "none" : "close"}
    />
  );
}
