import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Shortcut } from "@/components/ui/shortcut";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { buildShortcutSections, filterShortcutHelpSections } from "@/core-actions";
import { getDisplayPlatform, useKeybindings } from "@/keyboard";
import { usePluginShortcutSections } from "@/plugins/shortcuts";
import { useInstalledPlugins } from "@/plugins/registry";

const SNAP_POINTS: string[] = ["70%", "92%"];

export function KeyboardShortcutsDialog() {
  const { t } = useTranslation();
  const open = useKeyboardShortcutsStore((s) => s.shortcutsDialogOpen);
  const setOpen = useKeyboardShortcutsStore((s) => s.setShortcutsDialogOpen);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  const handleClose = useCallback(() => setOpen(false), [setOpen]);
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("settings.shortcuts.dialogTitle"),
      search: {
        onChange: setQuery,
        resetKey: Number(open),
        placeholder: t("settings.shortcuts.searchPlaceholder"),
        autoFocus: true,
      },
    }),
    [open, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={open}
      onClose={handleClose}
      testID="keyboard-shortcuts-dialog"
      snapPoints={SNAP_POINTS}
    >
      <ShortcutsDialogContent query={query} />
    </AdaptiveModalSheet>
  );
}

function ShortcutsDialogContent({ query }: { query: string }) {
  const { t } = useTranslation();
  const shortcutOs = getShortcutOs();
  // Effective bindings, so a shortcut the user unassigned lists no keys here
  // instead of advertising a default that no longer fires.
  const bindings = useKeybindings();
  const pluginSections = usePluginShortcutSections(useInstalledPlugins());
  const sections = useMemo(
    () =>
      buildShortcutSections({
        bindings,
        platform: getDisplayPlatform(),
        translate: t,
        sections: pluginSections,
      }),
    [bindings, pluginSections, t],
  );
  const visibleSections = useMemo(
    () => filterShortcutHelpSections({ sections, query, shortcutOs }),
    [query, sections, shortcutOs],
  );

  return (
    <View testID="keyboard-shortcuts-dialog-content" style={styles.content}>
      {visibleSections.map((section) => (
        <View key={section.id} style={styles.section}>
          <Text style={styles.sectionTitle}>{section.title}</Text>
          <View style={styles.rows}>
            {section.rows.map((row) => (
              <View key={row.id} style={styles.row} testID={`shortcut-help-row-${row.id}`}>
                <View style={styles.rowText}>
                  <Text style={styles.rowLabel}>{row.label}</Text>
                  {row.note ? <Text style={styles.rowNote}>{row.note}</Text> : null}
                </View>
                {row.chord === null ? (
                  <Text style={styles.rowUnassigned}>{t("settings.shortcuts.unassigned")}</Text>
                ) : (
                  <Shortcut chord={row.chord} style={styles.rowShortcut} />
                )}
              </View>
            ))}
          </View>
        </View>
      ))}
      {visibleSections.length === 0 ? (
        <Text style={styles.empty}>{t("common.empty.noResults")}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: {
    gap: theme.spacing[4],
  },
  section: {
    gap: theme.spacing[2],
  },
  sectionTitle: {
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foregroundMuted,
  },
  rows: {
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.surface2,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
  },
  rowLabel: {
    fontSize: theme.fontSize.base,
    color: theme.colors.foreground,
  },
  rowNote: {
    marginTop: 2,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  rowShortcut: {
    alignSelf: "flex-start",
  },
  // Matches the settings row's unassigned label, so the two screens describe the
  // same state the same way.
  rowUnassigned: {
    alignSelf: "flex-start",
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
  empty: {
    paddingVertical: theme.spacing[6],
    textAlign: "center",
    fontSize: theme.fontSize.base,
    color: theme.colors.foregroundMuted,
  },
}));
