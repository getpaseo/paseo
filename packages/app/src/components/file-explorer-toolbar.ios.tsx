import {
  Button,
  Divider,
  Host,
  HStack,
  Image,
  Menu,
  Picker,
  ProgressView,
  Text,
} from "@expo/ui/swift-ui";
import {
  accessibilityIdentifier,
  accessibilityLabel,
  buttonStyle,
  contentShape,
  font,
  frame,
  lineLimit,
  menuIndicator,
  menuStyle,
  pickerStyle,
  shapes,
  tag,
} from "@expo/ui/swift-ui/modifiers";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { PillSurface } from "@/components/ui/pill-surface";
import type { SortOption } from "@/stores/panel-store";
import type { Theme } from "@/styles/theme";
import type { FileExplorerToolbarProps } from "./file-explorer-toolbar";

const ThemedHost = withUnistyles(Host);
const hostTheme = (theme: Theme) => ({
  colorScheme: theme.colorScheme,
  seedColor: theme.colors.foreground,
});
const menuChrome = [menuStyle("button"), buttonStyle("plain"), menuIndicator("hidden")];
const buttonFrame = [frame({ width: 44, height: 44 }), contentShape(shapes.rectangle())];

const addLabel = <Image systemName="plus" size={18} modifiers={buttonFrame} />;

export function FileExplorerToolbar({
  sort,
  onSelectSort,
  sortLabels,
  showHiddenFiles,
  refreshing,
  onToggleHidden,
  onRefresh,
  onNewFile,
  onNewFolder,
}: FileExplorerToolbarProps) {
  const { t } = useTranslation();
  const hiddenLabel = showHiddenFiles
    ? t("workspace.fileExplorer.actions.hideHiddenFiles")
    : t("workspace.fileExplorer.actions.showHiddenFiles");
  const sortLabel = useMemo(
    () => (
      <HStack spacing={6} modifiers={[frame({ height: 44 }), contentShape(shapes.rectangle())]}>
        <Image systemName="arrow.up.arrow.down" size={14} />
        <Text
          modifiers={[
            font({ textStyle: "body" }),
            lineLimit(1),
            accessibilityIdentifier("files-sort-label"),
          ]}
        >
          {sortLabels[sort]}
        </Text>
        <Image systemName="chevron.down" size={11} />
      </HStack>
    ),
    [sortLabels, sort],
  );
  return (
    <View style={styles.toolbar} testID="files-pane-header">
      <ThemedHost uniProps={hostTheme} ignoreSafeArea="all" matchContents style={styles.sort}>
        <Menu
          label={sortLabel}
          modifiers={[...menuChrome, accessibilityIdentifier("files-sort-trigger")]}
        >
          <Picker<SortOption>
            selection={sort}
            onSelectionChange={onSelectSort}
            modifiers={[pickerStyle("inline")]}
          >
            <Text modifiers={[tag("name")]}>{sortLabels.name}</Text>
            <Text modifiers={[tag("modified")]}>{sortLabels.modified}</Text>
            <Text modifiers={[tag("size")]}>{sortLabels.size}</Text>
          </Picker>
          <Divider />
          <Button
            label={hiddenLabel}
            systemImage={showHiddenFiles ? "eye.slash" : "eye"}
            onPress={onToggleHidden}
            modifiers={[accessibilityIdentifier("files-hidden-toggle")]}
          />
        </Menu>
      </ThemedHost>
      <PillSurface interactive={false} floating={false}>
        <ThemedHost uniProps={hostTheme} ignoreSafeArea="all" matchContents>
          <HStack spacing={0}>
            {onNewFile && onNewFolder ? (
              <Menu
                label={addLabel}
                modifiers={[
                  ...menuChrome,
                  accessibilityLabel(t("workspace.fileActions.moreActions")),
                  accessibilityIdentifier("files-create"),
                ]}
              >
                <Button
                  label={t("workspace.fileActions.newFile")}
                  systemImage="doc.badge.plus"
                  onPress={onNewFile}
                  modifiers={[accessibilityIdentifier("files-new-file")]}
                />
                <Button
                  label={t("workspace.fileActions.newFolder")}
                  systemImage="folder.badge.plus"
                  onPress={onNewFolder}
                  modifiers={[accessibilityIdentifier("files-new-folder")]}
                />
              </Menu>
            ) : null}
            {refreshing ? (
              <ProgressView
                modifiers={[
                  ...buttonFrame,
                  accessibilityLabel(t("workspace.fileExplorer.actions.refreshing")),
                ]}
              />
            ) : (
              <Button
                onPress={onRefresh}
                modifiers={[
                  buttonStyle("plain"),
                  accessibilityIdentifier("files-refresh"),
                  accessibilityLabel(t("workspace.fileExplorer.actions.refresh")),
                ]}
              >
                <Image systemName="arrow.clockwise" size={17} modifiers={buttonFrame} />
              </Button>
            )}
          </HStack>
        </ThemedHost>
      </PillSurface>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface0,
  },
  sort: { flexShrink: 1 },
}));
