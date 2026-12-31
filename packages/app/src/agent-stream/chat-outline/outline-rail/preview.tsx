import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useOverlayKeyHandler, type KeyboardInputEvent } from "@/keyboard";
import { useOverlayLayer } from "@/lib/overlay-root";
import { CHAT_OUTLINE_POPOVER_GAP, CHAT_OUTLINE_RAIL_WIDTH } from "../geometry";

const PREVIEW_WIDTH = 260;
const PREVIEW_HEIGHT = 48;
const PREVIEW_KEYS = ["Escape"];

export interface ChatOutlinePreviewProps {
  text: string;
  onDismiss: () => void;
}

/** The start of one prompt, beside the tick that stands for it. */
export function ChatOutlinePreview({ text, onDismiss }: ChatOutlinePreviewProps) {
  const layer = useOverlayLayer("floating");
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent): boolean => {
      if (event.key !== "Escape") return false;
      onDismiss();
      event.preventDefault();
      event.stopPropagation();
      return true;
    },
    [onDismiss],
  );
  useOverlayKeyHandler({
    name: "paseo.chat-outline-preview",
    keys: PREVIEW_KEYS,
    active: true,
    layer,
    onKeyDown: handleKeyDown,
  });

  return (
    <View style={styles.preview} aria-hidden testID="chat-outline-preview">
      <Text style={styles.text} numberOfLines={2}>
        {text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  preview: {
    position: "absolute",
    left: CHAT_OUTLINE_RAIL_WIDTH + CHAT_OUTLINE_POPOVER_GAP,
    top: "50%",
    marginTop: -PREVIEW_HEIGHT / 2,
    width: PREVIEW_WIDTH,
    height: PREVIEW_HEIGHT,
    justifyContent: "center",
    paddingHorizontal: theme.spacing[3],
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    pointerEvents: "none",
    ...theme.shadow.md,
  },
  text: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foreground,
  },
}));
