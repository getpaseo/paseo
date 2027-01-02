import type { WorkspaceDeepLinkTarget } from "@getpaseo/protocol/workspace-deep-link";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import { Button } from "@/components/ui/button";

const header = { title: "Add project from link?" };

export function WorkspaceRegistrationSheet({
  target,
  onCancel,
  onConfirm,
}: {
  target: WorkspaceDeepLinkTarget;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { hint } = useSettingsRowLayout();
  const hostHint = useMemo(
    () => (
      <Text selectable style={hint}>
        {target.serverId}
      </Text>
    ),
    [hint, target.serverId],
  );
  const directoryHint = useMemo(
    () => (
      <Text selectable style={hint}>
        {target.path}
      </Text>
    ),
    [hint, target.path],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onCancel}
      testID="workspace-link-registration"
    >
      <SettingsCard>
        <SettingsRow label="Host" hint={hostHint} />
        <SettingsRow label="Directory" hint={directoryHint} />
      </SettingsCard>
      <View style={styles.actions}>
        <Button variant="secondary" onPress={onCancel}>
          Cancel
        </Button>
        <Button variant="default" onPress={onConfirm}>
          Add project
        </Button>
      </View>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
}));
