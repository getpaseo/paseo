import { isIOS } from "@/constants/platform";
import { iosGroupColor } from "@/styles/ios-surfaces";
import type { ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import CornerUpLeft from "lucide-react-native/icons/corner-up-left";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { CHAT_COLUMN_RAIL_DATASET } from "@/chat-rail";
import { StatusIcon } from "@/components/status-icon";
import { Button } from "@/components/ui/button";
import { FOOTER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import type { Theme } from "@/styles/theme";
import { useParentAgent, type ParentAgent } from "./use-parent-agent";

function ParentIcon({
  icon: Icon,
  size,
  color = "",
}: {
  icon: ParentAgent["icon"];
  size: number;
  color?: string;
}) {
  return <Icon size={size} color={color} />;
}

const ThemedParentIcon = withUnistyles(ParentIcon);
const ICON_SIZE = 16;
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });

/** Stands in the composer's place on a subagent shown without one: who the parent is, and the way back. */
export function ParentAgentCallout({
  serverId,
  parentAgentId,
}: {
  serverId: string;
  parentAgentId: string;
}): ReactElement {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const parent = useParentAgent(serverId, parentAgentId);

  return (
    <View style={styles.rail} dataSet={CHAT_COLUMN_RAIL_DATASET}>
      <View
        style={[styles.callout, isCompact ? styles.calloutCompact : styles.calloutWide]}
        testID="parent-agent-callout"
      >
        <StatusIcon statusBucket={parent.statusBucket} size={ICON_SIZE} backdrop="surface1">
          <ThemedParentIcon icon={parent.icon} size={ICON_SIZE} uniProps={foregroundColorMapping} />
        </StatusIcon>
        <Text style={styles.title} numberOfLines={1}>
          {parent.label ?? t("subagents.parent.parentAgent")}
        </Text>
        <Button
          variant="secondary"
          leftIcon={CornerUpLeft}
          onPress={parent.open}
          testID="parent-agent-callout-open"
        >
          {t("subagents.parent.openParent")}
        </Button>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The composer's rail, so the callout sits where the composer would.
  rail: {
    minHeight: FOOTER_HEIGHT,
    alignItems: "center",
    width: "100%",
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[4],
  },
  callout: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    backgroundColor: isIOS ? iosGroupColor(theme) : theme.colors.surface1,
    borderWidth: isIOS ? 0 : theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: isIOS ? 22 : theme.borderRadius["2xl"],
    ...(isIOS ? { borderCurve: "continuous" } : {}),
    padding: theme.spacing[3],
  },
  calloutCompact: {
    paddingRight: theme.spacing[3],
  },
  calloutWide: {
    paddingRight: theme.spacing[4],
  },
  // Shrinks before the button does, so Open parent never wraps or leaves the row.
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: isIOS ? 16 : theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
}));
