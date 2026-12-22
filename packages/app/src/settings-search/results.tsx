import { useCallback } from "react";
import { View, type PressableStateCallbackType } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { SettingsSearchItem } from "./search";

interface ResultIconProps {
  icon: SettingsSearchItem["icon"];
  size: number;
  color?: string;
}

function ResultIcon({ icon: Icon, size, color = "" }: ResultIconProps) {
  return <Icon size={size} color={color} />;
}

const ThemedResultIcon = withUnistyles(ResultIcon);

function mutedColorMapping(theme: Theme) {
  return { color: theme.colors.foregroundMuted };
}

interface SettingsSearchResultsProps {
  results: readonly SettingsSearchItem[];
  onOpen: (item: SettingsSearchItem) => void;
}

/** Takes the place of the settings sidebar's pages while its search holds text. */
export function SettingsSearchResults({ results, onOpen }: SettingsSearchResultsProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  if (results.length === 0) {
    return (
      <Text
        style={[styles.empty, isCompact ? styles.emptyCompact : styles.emptyWide]}
        testID="settings-search-empty"
      >
        {t("shell.commandCenter.noMatches")}
      </Text>
    );
  }
  return (
    <View style={styles.list} testID="settings-search-results">
      <SettingsSearchResultGroup results={results} isCompact={isCompact} onOpen={onOpen} />
    </View>
  );
}

interface SettingsSearchResultGroupProps {
  results: readonly SettingsSearchItem[];
  isCompact: boolean;
  onOpen: (item: SettingsSearchItem) => void;
}

function SettingsSearchResultGroup({ results, isCompact, onOpen }: SettingsSearchResultGroupProps) {
  return (
    <View style={isCompact ? styles.islandCompact : styles.islandWide}>
      {results.map((item) => (
        <SettingsSearchResultRow key={item.id} item={item} isCompact={isCompact} onOpen={onOpen} />
      ))}
    </View>
  );
}

interface SettingsSearchResultRowProps {
  item: SettingsSearchItem;
  isCompact: boolean;
  onOpen: (item: SettingsSearchItem) => void;
}

function SettingsSearchResultRow({ item, isCompact, onOpen }: SettingsSearchResultRowProps) {
  const open = useCallback(() => onOpen(item), [item, onOpen]);
  const rowStyle = useCallback(
    ({ hovered }: PressableStateCallbackType & { hovered?: boolean }) => [
      styles.row,
      isCompact ? styles.rowCompact : styles.rowWide,
      Boolean(hovered) && styles.rowHovered,
    ],
    [isCompact],
  );
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={item.pageTitle === null ? item.title : `${item.title}, ${item.pageTitle}`}
      onPress={open}
      style={rowStyle}
      highlightStyle={styles.rowPressed}
      testID={`settings-search-result-${item.id}`}
    >
      <ThemedResultIcon
        icon={item.icon}
        size={isCompact ? ICON_SIZE.lg : ICON_SIZE.md}
        uniProps={mutedColorMapping}
      />
      <ResultLabels item={item} isCompact={isCompact} />
    </PressHighlight>
  );
}

function ResultLabels({ item, isCompact }: { item: SettingsSearchItem; isCompact: boolean }) {
  return (
    <View style={styles.text}>
      <Text
        style={[styles.title, isCompact ? styles.titleCompact : styles.titleWide]}
        numberOfLines={2}
      >
        {item.title}
      </Text>
      {item.pageTitle === null ? null : (
        <Text style={styles.page} numberOfLines={1}>
          {item.pageTitle}
        </Text>
      )}
    </View>
  );
}

// Spacing follows the settings sidebar's own rows, whose place these take.
const styles = StyleSheet.create((theme) => ({
  list: {
    marginVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
  },
  islandCompact: {
    gap: 2,
    borderRadius: theme.borderRadius["2xl"],
    overflow: "hidden",
  },
  islandWide: {
    gap: theme.spacing[0.5],
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[1.5],
  },
  rowCompact: {
    gap: theme.spacing[3],
    minHeight: 60,
    paddingHorizontal: theme.spacing[4],
    backgroundColor: theme.colors.surface1,
  },
  rowWide: {
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
  },
  rowHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  rowPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  text: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    color: theme.colors.foreground,
  },
  titleCompact: {
    fontSize: theme.fontSize.lg,
  },
  titleWide: {
    fontSize: theme.fontSize.base,
  },
  page: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    paddingVertical: theme.spacing[3],
  },
  emptyCompact: {
    paddingHorizontal: theme.spacing[6],
  },
  emptyWide: {
    paddingHorizontal: theme.spacing[4],
  },
}));
