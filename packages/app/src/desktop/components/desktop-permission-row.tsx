import { View, Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Check from "lucide-react-native/icons/check";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import type { DesktopPermissionStatus } from "@/desktop/permissions/desktop-permissions";

export interface DesktopPermissionRowProps {
  title: string;
  status: DesktopPermissionStatus | null;
  isRequesting: boolean;
  labels: {
    granted: string;
    request: string;
    requesting: string;
  };
  onRequest: () => void;
}

const ThemedCheck = withUnistyles(Check, (theme) => ({
  size: theme.iconSize.sm,
  color: theme.colors.foregroundMuted,
}));

export function DesktopPermissionRow({
  title,
  status,
  isRequesting,
  labels,
  onRequest,
}: DesktopPermissionRowProps) {
  const state = status?.state ?? "unknown";
  const isGranted = state === "granted";
  const shouldShowDetail =
    status !== null &&
    status.detail.trim().length > 0 &&
    state !== "granted" &&
    state !== "prompt" &&
    state !== "not-granted";

  return (
    <SettingsRow label={title} hint={shouldShowDetail ? status.detail : undefined}>
      {isGranted ? (
        <View style={styles.permissionStatusPill}>
          <ThemedCheck />
          <Text style={styles.permissionStatusText}>{labels.granted}</Text>
        </View>
      ) : (
        <Button variant="outline" onPress={onRequest} disabled={isRequesting}>
          {isRequesting ? labels.requesting : labels.request}
        </Button>
      )}
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  permissionStatusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    borderRadius: theme.borderRadius.full,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface3,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 4,
    minWidth: 88,
    justifyContent: "center",
  },
  permissionStatusText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
}));
