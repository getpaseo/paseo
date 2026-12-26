import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings";
import { Switch } from "@/components/ui/switch";

export function MuteAudioWhileDictatingRow({
  isSupported,
  value,
  onChange,
}: {
  isSupported: boolean;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  if (!isSupported) {
    return null;
  }
  const label = t("settings.voice.dictation.muteAudio");
  return (
    <SettingsRow label={label}>
      <Switch value={value} onValueChange={onChange} accessibilityLabel={label} />
    </SettingsRow>
  );
}
