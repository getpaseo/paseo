import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsSection, SettingsSelect } from "@/components/settings";
import {
  offeredSidebarSorts,
  resolveProjectSort,
  resolveSidebarSort,
  sortNeedsHostSortTimes,
} from "@/components/sidebar/sidebar-sort";
import { useSidebarSettingsWorkspaceSortSupported } from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";

const groupingModes = ["project", "status", "none"] as const;

export function SidebarWorkspacesSection() {
  const { t } = useTranslation();
  const grouping = useSidebarViewStore((state) => state.groupMode);
  const setGrouping = useSidebarViewStore((state) => state.setGroupMode);
  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const setWorkspaceSort = useSidebarViewStore((state) => state.setWorkspaceSort);
  const workspaceSortSupported = useSidebarSettingsWorkspaceSortSupported();
  const effectiveSort = resolveSidebarSort(grouping, workspaceSort);
  const sortModes = offeredSidebarSorts(effectiveSort === null ? "project" : grouping);
  const hints = [];
  if (grouping === "project") hints.push(t("settings.appearance.sidebar.workspaces.manualHint"));
  if (grouping === "status") hints.push(t("settings.appearance.sidebar.workspaces.statusHint"));
  if (effectiveSort !== null && !workspaceSortSupported) {
    hints.push(t("sidebar.display.sort.updateHost"));
  }

  return (
    <SettingsSection title={t("settings.appearance.sidebar.workspaces.title")}>
      <SettingsCard>
        <SettingsSelect
          label={t("sidebar.display.grouping.label")}
          value={grouping}
          options={groupingModes.map((value) => ({
            value,
            label: t(`sidebar.display.grouping.${value}`),
          }))}
          onValueChange={setGrouping}
        />
        <SettingsSelect
          label={t("settings.appearance.sidebar.workspaces.sortLabel")}
          hint={hints.join("\n") || undefined}
          disabled={effectiveSort === null}
          value={effectiveSort ?? resolveProjectSort(workspaceSort)}
          options={sortModes.map((value) => ({
            value,
            label: t(`sidebar.display.sort.${value}`),
            disabled: sortNeedsHostSortTimes(value) && !workspaceSortSupported,
          }))}
          onValueChange={setWorkspaceSort}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
