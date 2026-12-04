import type { WorkspaceDeepLinkTarget } from "@getpaseo/protocol/workspace-deep-link";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";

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
  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={onCancel}
      testID="workspace-link-registration"
    >
      <View style={settingsStyles.card}>
        <View style={[settingsStyles.row, settingsStyles.rowBorder]}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>Host</Text>
            <Text selectable style={settingsStyles.rowHint}>
              {target.serverId}
            </Text>
          </View>
        </View>
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <Text style={settingsStyles.rowTitle}>Directory</Text>
            <Text selectable style={settingsStyles.rowHint}>
              {target.path}
            </Text>
          </View>
        </View>
      </View>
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
