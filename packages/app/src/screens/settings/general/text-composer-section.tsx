import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@/components/settings";
import { useAppSettings } from "@/hooks/use-settings";

export function TextComposerSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const handleChange = useCallback(
    (showTextComposer: boolean) => void updateSettings({ showTextComposer }),
    [updateSettings],
  );
  return (
    <SettingsSection title={t("settings.general.textComposer.section")}>
      <SettingsCard>
        <SettingsSwitch
          label={t("settings.general.textComposer.label")}
          hint={t("settings.general.textComposer.hint")}
          value={settings.showTextComposer}
          onValueChange={handleChange}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
