import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings";
import { Switch } from "@/components/ui/switch";

export function MuteAudioWhileDictatingRow({
  value,
  onChange,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  const { t } = useTranslation();
  const label = t("settings.voice.dictation.muteAudio");
  return (
    <SettingsRow label={label}>
      <Switch value={value} onValueChange={onChange} accessibilityLabel={label} />
    </SettingsRow>
  );
}
