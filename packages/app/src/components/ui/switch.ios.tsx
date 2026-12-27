import { Switch as NativeSwitch, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { SwitchProps } from "./switch";

/** A containing row owns the action and announces its checked state. */
export function SwitchIndicator({ value }: { value: boolean }) {
  return (
    <View pointerEvents="none" accessibilityElementsHidden>
      <NativeSwitch value={value} accessible={false} />
    </View>
  );
}

export function Switch({ value, testID, style, ...props }: SwitchProps) {
  if (value === null) return <View testID={testID} style={[styles.placeholder, style]} />;
  return <NativeSwitch testID={testID} value={value} style={style} {...props} />;
}

const styles = StyleSheet.create({ placeholder: { width: 51, height: 31 } });
