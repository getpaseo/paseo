import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  SettingsCard,
  SettingsCollapsibleRow,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import {
  filePanelIcon,
  filePanelOptionLabel,
  filePanelSelectorLabel,
  useFilePanelSettings,
  type FilePanel,
  type FilePanelSettings,
  type FilePanelSettingsRow,
} from "@/file-panels";
import { PluginIconView } from "@/plugins/icons";
import type { Theme } from "@/styles/theme";

const MENU_ICON_SIZE = 16;

const ThemedPanelIcon = withUnistyles(PluginIconView);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** Which panel opens each file type, for the types more than one panel claims. */
export function FilesSection() {
  const { t } = useTranslation();
  const { groups, choose } = useFilePanelSettings();
  if (groups.length === 0) {
    return null;
  }
  return (
    <SettingsSection title={t("settings.files.title")} testID="file-panel-settings">
      <SettingsCard testID="file-panel-settings-card">
        {groups.map((rows) => (
          <FilePanelGroup key={rows[0].selectorKey} rows={rows} onChoose={choose} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

type Row = FilePanelSettingsRow<FilePanel>;
type Choose = FilePanelSettings["choose"];

function FilePanelGroup({ rows, onChoose }: { rows: readonly Row[]; onChoose: Choose }) {
  const { t } = useTranslation();
  const first = rows[0];
  if (rows.length === 1) return <FilePanelSettingsRowView row={first} onChoose={onChoose} />;

  const labels = rows
    .slice(0, 3)
    .map((row) => filePanelSelectorLabel(row.selectorKey))
    .join(", ");
  const label = rows.length > 3 ? `${labels} +${rows.length - 3}` : labels;
  const mixed = rows.some((row) => row.associatedPanelId !== first.associatedPanelId);
  const value = mixed ? t("settings.files.mixed") : associatedValueLabel(t, first);
  return (
    <SettingsCollapsibleRow
      label={label}
      summary={value}
      testID={`file-panel-group-${first.selectorKey}`}
    >
      <FilePanelSettingsRowView row={first} group={rows} mixed={mixed} onChoose={onChoose} />
      {rows.map((row) => (
        <FilePanelSettingsRowView key={row.selectorKey} row={row} onChoose={onChoose} />
      ))}
    </SettingsCollapsibleRow>
  );
}

function FilePanelSettingsRowView({
  row,
  group,
  mixed = false,
  onChoose,
}: {
  row: Row;
  group?: readonly Row[];
  mixed?: boolean;
  onChoose: Choose;
}) {
  const { t } = useTranslation();
  const { selectorKey } = row;
  const label = group ? t("settings.files.applyToAll") : filePanelSelectorLabel(selectorKey);
  const associatedPanelId = mixed ? undefined : row.associatedPanelId;
  const value = mixed ? t("settings.files.mixed") : associatedValueLabel(t, row);
  const keys = useMemo(
    () => group?.map((item) => item.selectorKey) ?? [selectorKey],
    [group, selectorKey],
  );
  const choose = useCallback((panelId: string) => onChoose(keys, panelId), [onChoose, keys]);
  const askAgain = useCallback(() => onChoose(keys, null), [onChoose, keys]);
  return (
    <SettingsRow
      label={label}
      testID={
        group ? `file-panel-group-all-${selectorKey}` : `file-panel-settings-row-${selectorKey}`
      }
    >
      <View style={styles.controls}>
        <DropdownMenu>
          <DropdownTrigger
            disabled={row.candidates.length === 0}
            accessibilityRole="button"
            accessibilityLabel={`${label}: ${value}`}
          >
            {value}
          </DropdownTrigger>
          <DropdownMenuContent
            side="bottom"
            align="end"
            minWidth={260}
            maxWidth={360}
            testID="file-panel-settings-menu"
          >
            {row.candidates.map((panel) => (
              <FilePanelOption
                key={panel.id}
                panel={panel}
                selected={panel.id === associatedPanelId}
                onSelect={choose}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant="outline"
          onPress={askAgain}
          disabled={associatedPanelId === null}
          accessibilityLabel={
            group ? t("settings.files.askAgainAll") : t("settings.files.askAgainFor", { label })
          }
        >
          {group ? t("settings.files.askAgainAll") : t("settings.files.askAgain")}
        </Button>
      </View>
    </SettingsRow>
  );
}

/** What the dropdown shows: the remembered panel, or that Paseo asks on every open. */
function associatedValueLabel(t: TFunction, row: FilePanelSettingsRow<FilePanel>): string {
  if (row.associatedPanelId === null) return t("settings.files.askEveryTime");
  const panel = row.candidates.find((candidate) => candidate.id === row.associatedPanelId);
  return panel ? filePanelOptionLabel(t, panel) : t("settings.files.unavailable");
}

function FilePanelOption({
  panel,
  selected,
  onSelect,
}: {
  panel: FilePanel;
  selected: boolean;
  onSelect(panelId: string): void;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => onSelect(panel.id), [onSelect, panel.id]);
  const leading = useMemo(
    () => (
      <ThemedPanelIcon
        icon={filePanelIcon(panel)}
        size={MENU_ICON_SIZE}
        uniProps={mutedIconMapping}
      />
    ),
    [panel],
  );
  return (
    <DropdownMenuItem selected={selected} leading={leading} onSelect={select}>
      {filePanelOptionLabel(t, panel)}
    </DropdownMenuItem>
  );
}

const styles = StyleSheet.create((theme) => ({
  controls: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));
