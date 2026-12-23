import { StyleSheet } from "react-native-unistyles";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { isWeb } from "@/constants/platform";

export function WrappedCode({ children, testID }: { children: string; testID?: string }) {
  return (
    <ScrollableCodeSurface horizontal={false} textStyle={styles.text} testID={testID}>
      {children}
    </ScrollableCodeSurface>
  );
}
const styles = StyleSheet.create(() => ({
  text: {
    lineHeight: 18,
    ...(isWeb ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } : null),
  },
}));
