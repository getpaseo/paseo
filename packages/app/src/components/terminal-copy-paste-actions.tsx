import { useCallback, useMemo } from "react";
import Copy from "lucide-react-native/icons/copy";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { PillSurface } from "@/components/ui/pill-surface";
import { isIOS } from "@/constants/platform";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { Pressable, Text, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";

export interface TerminalPasteActionProps {
  disabled: boolean;
  onPaste: () => void;
}

export function TerminalPasteAction({ disabled, onPaste }: TerminalPasteActionProps) {
  return (
    <TerminalActionButton
      label="Paste"
      accessibilityLabel="Paste"
      testID="terminal-paste"
      disabled={disabled}
      onPress={onPaste}
      variant="key"
    />
  );
}

export interface TerminalFloatingCopyActionProps {
  hasSelection: boolean;
  onCopy: () => void;
}

export function TerminalFloatingCopyAction({
  hasSelection,
  onCopy,
}: TerminalFloatingCopyActionProps) {
  const { t } = useTranslation();
  if (!hasSelection) {
    return null;
  }

  if (isIOS) {
    return (
      <PillSurface>
        <Button
          variant="ghost"
          testID="terminal-copy"
          onPress={onCopy}
          leftIcon={Copy}
          style={styles.copyControl}
        >
          {t("common.actions.copy")}
        </Button>
      </PillSurface>
    );
  }

  return (
    <TerminalActionButton
      label="Copy"
      accessibilityLabel="Copy"
      testID="terminal-copy"
      onPress={onCopy}
      variant="floating"
    />
  );
}

interface TerminalActionButtonProps {
  label: string;
  accessibilityLabel: string;
  testID: string;
  disabled?: boolean;
  onPress: () => void;
  variant: "key" | "floating";
}

function TerminalActionButton({
  label,
  accessibilityLabel,
  testID,
  disabled = false,
  onPress,
  variant,
}: TerminalActionButtonProps) {
  const pressableStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      variant === "floating" ? styles.floatingButton : terminalKeyStyles.keyButton,
      variant === "key" && styles.pasteKey,
      disabled && terminalKeyStyles.keyButtonDisabled,
      (Boolean(hovered) || pressed) &&
        !disabled &&
        (variant === "floating"
          ? styles.floatingButtonHovered
          : terminalKeyStyles.keyButtonHovered),
    ],
    [disabled, variant],
  );
  const textStyle = useMemo(
    () => [variant === "floating" ? styles.floatingButtonText : terminalKeyStyles.keyButtonText],
    [variant],
  );
  const accessibilityState = useMemo(() => ({ disabled }), [disabled]);

  const handlePress = useCallback(() => {
    if (!disabled) {
      onPress();
    }
  }, [disabled, onPress]);

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      disabled={disabled}
      testID={testID}
      onPress={handlePress}
      style={pressableStyle}
    >
      <Text style={textStyle}>{label}</Text>
    </Pressable>
  );
}

export const terminalKeyStyles = StyleSheet.create((theme) => ({
  keyButton: {
    flex: 1,
    minWidth: 0,
    height: isIOS ? 38 : 34,
    borderRadius: isIOS ? 10 : theme.borderRadius.md,
    borderWidth: isIOS ? 0 : 1,
    borderColor: theme.colors.border,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: theme.spacing[1],
    backgroundColor: isIOS ? iosGroupColor(theme) : theme.colors.surface1,
  },
  keyButtonHovered: {
    backgroundColor: isIOS ? theme.colors.surface3 : theme.colors.surface2,
  },
  keyButtonDisabled: {
    opacity: 0.45,
  },
  keyButtonText: {
    color: isIOS ? theme.colors.foreground : theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    textAlign: "center",
  },
}));

const styles = StyleSheet.create((theme) => ({
  copyControl: {
    borderRadius: theme.borderRadius.full,
    minHeight: 44,
  },
  pasteKey: {
    borderColor: theme.colors.borderAccent,
  },
  floatingButton: {
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[1],
    backgroundColor: "rgba(32, 32, 32, 0.86)",
  },
  floatingButtonHovered: {
    backgroundColor: "rgba(48, 48, 48, 0.92)",
  },
  floatingButtonText: {
    color: "#f5f5f5",
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    textAlign: "center",
  },
}));
