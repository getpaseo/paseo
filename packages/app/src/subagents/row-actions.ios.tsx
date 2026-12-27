import { Button, Host, Menu } from "@expo/ui/swift-ui";
import { accessibilityLabel, frame, labelStyle } from "@expo/ui/swift-ui/modifiers";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { TOUCH_TARGET } from "@/components/ui/control-geometry";
import type { Theme } from "@/styles/theme";
import type { RowActionsProps } from "./row-actions";

const ThemedHost = withUnistyles(Host);
const size = { width: TOUCH_TARGET, height: TOUCH_TARGET };
const hostTheme = (theme: Theme) => ({
  colorScheme: theme.colorScheme,
  seedColor: theme.colors.foregroundMuted,
});

/** Keep the task itself easy to open, with secondary actions in one native menu. */
export function RowActions({
  rowId,
  children,
  displayLabel,
  onArchivePress,
  onDetachPress,
}: RowActionsProps) {
  const { t } = useTranslation();
  const title = t("sidebar.actions.moreActions");
  return (
    <View style={styles.row}>
      <View style={styles.task}>{children}</View>
      <ThemedHost uniProps={hostTheme} ignoreSafeArea="all" style={size}>
        <Menu
          label={title}
          systemImage="ellipsis"
          modifiers={[
            labelStyle("iconOnly"),
            frame(size),
            accessibilityLabel(`${displayLabel}, ${title}`),
          ]}
        >
          {onDetachPress ? (
            <Button
              testID={`subagents-track-detach-${rowId}`}
              label={t("subagents.detachTooltip")}
              systemImage="arrow.up.forward.app"
              onPress={onDetachPress}
            />
          ) : null}
          <Button
            testID={`subagents-track-archive-${rowId}`}
            label={t("subagents.archiveTooltip")}
            systemImage="archivebox"
            onPress={onArchivePress}
          />
        </Menu>
      </ThemedHost>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingRight: 12 },
  task: { flex: 1, minWidth: 0 },
});
