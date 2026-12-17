import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";

/** Native has no inline video decoder for a fetched file, so the panel points at Download. */
export function FileVideoPreview({
  extension,
}: {
  uri: string;
  extension?: string;
  testID?: string;
}) {
  const { t } = useTranslation();
  return (
    <View role="status" style={styles.status}>
      <Text style={styles.statusText}>
        {t("panels.file.documentUnsupported", {
          type: extension ? extension.toUpperCase() : t("panels.file.filePanels.builtin.video"),
        })}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  status: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.spacing[4],
  },
  statusText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    textAlign: "center",
  },
}));
