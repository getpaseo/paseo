import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  getHostRefusalActionLabel,
  type HostRefusalAction,
  type HostRefusalPresentation,
} from "@/hosts/host-refusal";

export function HostRefusalBody({
  presentation,
  centered = false,
  numberOfLines,
  testIDPrefix,
}: {
  presentation: HostRefusalPresentation;
  centered?: boolean;
  numberOfLines?: number;
  testIDPrefix?: string;
}) {
  if (!presentation.description && !presentation.hostMessage) return null;

  return (
    <View style={[styles.body, centered && styles.bodyCentered]}>
      {presentation.description ? (
        <Text
          dataDetectorType="none"
          numberOfLines={numberOfLines}
          style={[styles.description, centered && styles.textCentered]}
          testID={testIDPrefix ? `${testIDPrefix}-description` : undefined}
        >
          {presentation.description}
        </Text>
      ) : null}
      {presentation.hostMessage ? (
        <Text
          dataDetectorType="none"
          numberOfLines={numberOfLines}
          style={[styles.hostMessage, centered && styles.textCentered]}
          testID={testIDPrefix ? `${testIDPrefix}-host-message` : undefined}
        >
          {presentation.hostMessage}
        </Text>
      ) : null}
    </View>
  );
}

function FollowUpButton({
  action,
  onAction,
  size,
  disabled,
  testID,
}: {
  action: HostRefusalAction;
  onAction: (action: HostRefusalAction) => void;
  size?: "sm" | "md";
  disabled?: boolean;
  testID?: string;
}) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onAction(action), [action, onAction]);
  return (
    <Button variant="outline" size={size} onPress={handlePress} disabled={disabled} testID={testID}>
      {getHostRefusalActionLabel(action, t)}
    </Button>
  );
}

/** The refusal's actions after the primary one, in the order the presentation ranks them. */
export function HostRefusalFollowUps({
  presentation,
  onAction,
  size,
  disabled,
  testIDPrefix,
}: {
  presentation: HostRefusalPresentation;
  onAction: (action: HostRefusalAction) => void;
  size?: "sm" | "md";
  disabled?: boolean;
  testIDPrefix?: string;
}) {
  return presentation.secondaryActions.map((action) => (
    <FollowUpButton
      key={action.kind}
      action={action}
      onAction={onAction}
      size={size}
      disabled={disabled}
      testID={testIDPrefix ? `${testIDPrefix}-secondary-${action.kind}` : undefined}
    />
  ));
}

/** Inline refusal alert without action buttons (used in pairing sheets). */
export function HostRefusalInlineAlert({
  presentation,
  testID,
}: {
  presentation: HostRefusalPresentation;
  testID?: string;
}) {
  const description = useMemo(
    () =>
      presentation.description || presentation.hostMessage ? (
        <HostRefusalBody presentation={presentation} numberOfLines={3} testIDPrefix={testID} />
      ) : undefined,
    [presentation, testID],
  );

  return (
    <InlineAlert
      size="sm"
      variant="error"
      title={presentation.title}
      description={description}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  body: {
    gap: theme.spacing[1],
  },
  bodyCentered: {
    alignItems: "center",
  },
  description: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.4),
  },
  hostMessage: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: Math.round(theme.fontSize.sm * 1.4),
  },
  textCentered: {
    textAlign: "center",
  },
}));
