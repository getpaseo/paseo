import { memo, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import Split from "lucide-react-native/icons/split";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useSessionStore } from "@/stores/session-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";

const StyledForkIcon = withUnistyles(Split, (theme) => ({
  color: theme.colors.foregroundMuted,
}));

export interface ForkContinueMarkerViewProps {
  /** Opens the source chat. Omitted when the source is gone, which shows plain text. */
  onOpenSource?: () => void;
}

/** Closes the messages a fork copied from its source chat. */
export const ForkContinueMarkerView = memo(function ForkContinueMarkerView({
  onOpenSource,
}: ForkContinueMarkerViewProps) {
  const { t } = useTranslation();
  const label = onOpenSource
    ? t("message.forkMarker.continueFromChat")
    : t("message.forkMarker.sourceUnavailable");
  const content = (
    <View style={styles.content}>
      <StyledForkIcon size={12} />
      <Text style={styles.text} numberOfLines={1} ellipsizeMode="tail">
        {label}
      </Text>
    </View>
  );

  return (
    <View style={styles.row} testID="fork-continue-marker">
      <View style={styles.line} />
      {onOpenSource ? (
        <Button
          variant="ghost"
          size="sm"
          style={styles.button}
          onPress={onOpenSource}
          accessibilityLabel={label}
          testID="fork-continue-marker-open-source"
        >
          {content}
        </Button>
      ) : (
        <View style={styles.plain}>{content}</View>
      )}
      <View style={styles.line} />
    </View>
  );
});

export interface ForkContinueMarkerProps {
  serverId: string;
  sourceAgentId: string;
}

/** The fork marker in an agent's timeline: opens the source chat while it is still available. */
export const ForkContinueMarker = memo(function ForkContinueMarker({
  serverId,
  sourceAgentId,
}: ForkContinueMarkerProps) {
  const sourceAvailable = useSessionStore((state) => {
    const session = state.sessions[serverId];
    const source = session?.agents.get(sourceAgentId) ?? session?.agentDetails.get(sourceAgentId);
    return source != null && source.archivedAt == null;
  });
  const handleOpenSource = useCallback(() => {
    navigateToAgent({ serverId, agentId: sourceAgentId });
  }, [serverId, sourceAgentId]);

  return <ForkContinueMarkerView onOpenSource={sourceAvailable ? handleOpenSource : undefined} />;
});

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    width: "100%",
    paddingVertical: theme.spacing[2],
  },
  line: {
    flex: 1,
    minWidth: 12,
    height: 1,
    backgroundColor: theme.colors.border,
  },
  button: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "85%",
  },
  plain: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "85%",
    paddingHorizontal: theme.spacing[2],
  },
  content: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
    gap: theme.spacing[1.5],
  },
  text: {
    flexShrink: 1,
    minWidth: 0,
    fontFamily: theme.fontFamily.ui,
    fontSize: 13,
    color: theme.colors.foregroundMuted,
  },
}));
