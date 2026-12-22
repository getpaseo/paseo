import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { useAppSettings } from "@/hooks/use-settings";
import { useHardwareKeyboardPresent, supportsConfigurableComposerSendKeys } from "@/keyboard";
import { isWeb } from "@/constants/platform";

/**
 * The composer's settings. Vim editing exists on web and desktop, so the section is web only.
 */
export function ComposerSection() {
  return isWeb ? <ComposerVimSection /> : null;
}

function ComposerVimSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const shortcutsAvailable = useHardwareKeyboardPresent() && supportsConfigurableComposerSendKeys;
  const changeVim = useCallback(
    (composerVimKeybindings: boolean) => void updateSettings({ composerVimKeybindings }),
    [updateSettings],
  );
  // After the hooks: keyboard presence can change while the section is mounted.
  if (!shortcutsAvailable) return null;
  return (
    <SettingsSection title={t("settings.general.composer")}>
      <SettingsCard>
        <SettingsRow
          label={t("settings.general.composerVimKeybindings")}
          hint={t("settings.general.composerVimHint")}
        >
          <Switch
            value={settings.composerVimKeybindings}
            onValueChange={changeVim}
            accessibilityLabel={t("settings.general.composerVimKeybindings")}
            testID="composer-vim-keybindings-toggle"
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
