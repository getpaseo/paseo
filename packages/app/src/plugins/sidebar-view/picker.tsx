import { Text } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useHosts } from "@/runtime/host-runtime";
import { normalizeHostLabel } from "@/types/host-connection";
import { useInstalledPlugins } from "../registry";
import { resolveSidebarView, sidebarViews } from "./catalog";
import { useSidebarViewSelection } from "./selection";

export function SidebarViewPicker() {
  const { t } = useTranslation();
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const views = sidebarViews(useInstalledPlugins(), { hosts, localServerId });
  const { state, reload, setSelection, pending, error } = useSidebarViewSelection();
  let content;
  if (state.status === "loading") {
    content = (
      <SettingsRow label={t("settings.appearance.sidebar.view.label")}>
        <Text style={styles.message}>{t("common.loading")}</Text>
      </SettingsRow>
    );
  } else if (state.status === "error") {
    content = (
      <SettingsRow
        label={t("settings.appearance.sidebar.view.label")}
        hint={t("sidebar.view.readFailed")}
      >
        <Button onPress={reload}>{t("common.actions.retry")}</Button>
      </SettingsRow>
    );
  } else {
    const selected = resolveSidebarView(views, state.selection, localServerId);
    const missing = state.selection !== "default" && !selected;
    const value = selected?.id ?? "default";
    let hint: string | undefined;
    if (missing) hint = t("settings.appearance.sidebar.view.unavailable");
    if (error) hint = error.message;
    const hostById = new Map(hosts.map((host) => [host.serverId, host]));
    const counts = new Map<string, number>();
    for (const { legacyId } of views) {
      counts.set(legacyId, (counts.get(legacyId) ?? 0) + 1);
    }
    const options = [
      { value: "default", label: t("settings.appearance.sidebar.view.default") },
      ...views.map(({ id, legacyId, title, serverId }) => {
        if (counts.get(legacyId) === 1) return { value: id, label: title };
        const hostLabel = normalizeHostLabel(hostById.get(serverId)?.label, serverId);
        return { value: id, label: `${title} (${hostLabel})` };
      }),
    ];
    content = (
      <SettingsSelect
        label={t("settings.appearance.sidebar.view.label")}
        value={value}
        options={options}
        onValueChange={setSelection}
        disabled={pending}
        hint={hint}
      />
    );
  }
  return (
    <SettingsSection title={t("settings.appearance.sidebar.view.title")}>
      <SettingsCard>{content}</SettingsCard>
    </SettingsSection>
  );
}
const styles = StyleSheet.create((theme) => ({ message: { color: theme.colors.foregroundMuted } }));
