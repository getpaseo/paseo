import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";

/**
 * What a change does, at the top of the sheet that confirms it. While `isChecking`, a placeholder
 * takes the room of `text`, so what is below holds still when the answer arrives.
 */
export function ChangeSentence({
  text,
  isChecking,
  testID,
}: {
  text: string;
  isChecking: boolean;
  testID: string;
}) {
  if (isChecking) return <CheckingSentence text={text} testID={`${testID}-checking`} />;
  return (
    <Text style={styles.sentence} testID={testID}>
      {text}
    </Text>
  );
}

function CheckingSentence({ text, testID }: { text: string; testID: string }) {
  const pulse = useSkeletonPulse();
  return (
    <View
      aria-hidden
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID={testID}
    >
      <Text style={styles.hiddenSentence}>{text}</Text>
      <SkeletonPulse pulse={pulse} style={styles.placeholder} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const sentence = {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
  };
  return {
    sentence,
    hiddenSentence: { ...sentence, opacity: 0 },
    placeholder: {
      position: "absolute",
      left: 0,
      right: 0,
      top: theme.spacing[0.5],
      bottom: theme.spacing[0.5],
      borderRadius: theme.borderRadius.sm,
      backgroundColor: theme.colors.surface2,
    },
  };
});
