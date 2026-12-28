import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import RotateCw from "lucide-react-native/icons/rotate-cw";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export function PullRequestPaneError({
  onRetry,
  message,
}: {
  onRetry: () => void;
  message?: string;
}) {
  const { t } = useTranslation();
  const surfaceStyles = useSidebarSurfaceStyles();
  return (
    <View style={[styles.root, surfaceStyles.base]} testID="pr-pane-error">
      <Text style={styles.message}>{message ?? t("workspace.git.diff.failedRefresh")}</Text>
      <Button variant="ghost" size="sm" leftIcon={RotateCw} onPress={onRetry}>
        {t("common.actions.retry")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
  },
  message: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
