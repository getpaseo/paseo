import ChevronLeft from "lucide-react-native/icons/chevron-left";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";

/** An arrow over the left or right edge of an image area, centered vertically. */
export function ImageStepButton({
  direction,
  onPress,
  testID,
}: {
  direction: "previous" | "next";
  onPress: () => void;
  testID: string;
}) {
  const { t } = useTranslation();
  const previous = direction === "previous";
  return (
    <View style={[styles.rail, previous ? styles.previous : styles.next]}>
      <Button
        accessibilityLabel={t(
          previous ? "message.attachments.previousImage" : "message.attachments.nextImage",
        )}
        leftIcon={previous ? ChevronLeft : ChevronRight}
        size="sm"
        onPress={onPress}
        style={styles.button}
        testID={testID}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  rail: {
    position: "absolute",
    top: 0,
    bottom: 0,
    zIndex: 1,
    justifyContent: "center",
    pointerEvents: "box-none",
  },
  previous: { left: theme.spacing[2] },
  next: { right: theme.spacing[2] },
  button: { borderRadius: theme.borderRadius.full },
}));
