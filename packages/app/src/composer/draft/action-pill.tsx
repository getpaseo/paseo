import type { ReactElement } from "react";
import { Button } from "@/components/ui/button";
import { pillStyles } from "@/components/ui/pill";

interface ComposerDraftActionPillProps {
  testID: string;
  label: string;
  icon?: ReactElement | null;
  onPress: () => void;
  disabled?: boolean;
}

export function ComposerDraftActionPill({
  testID,
  label,
  icon,
  onPress,
  disabled = false,
}: ComposerDraftActionPillProps) {
  return (
    <Button
      variant="ghost"
      size="sm"
      testID={testID}
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      style={pillStyles.body}
      textStyle={pillStyles.label}
      leftIcon={icon}
    >
      {label}
    </Button>
  );
}
