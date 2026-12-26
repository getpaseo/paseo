import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import Volume2 from "lucide-react-native/icons/volume-2";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getAudioOutputs, setAudioOutput, type AudioOutput } from "@/voice/audio-output";

const OutputIcon = withUnistyles(Volume2, (theme) => ({
  size: theme.iconSize.lg,
  color: theme.colors.foreground,
}));

function OutputItem({ output }: { output: AudioOutput }) {
  const { t } = useTranslation();
  const select = useCallback(() => setAudioOutput(output.id), [output.id]);
  const kind = t(`realtimeVoice.outputs.${output.type}`);
  // Built-in outputs carry the phone's model as their name, which says nothing.
  const external = output.type !== "earpiece" && output.type !== "speaker";
  return (
    <DropdownMenuItem selected={output.selected} showSelectedCheck onSelect={select}>
      {external && output.name ? `${kind}: ${output.name}` : kind}
    </DropdownMenuItem>
  );
}

export function VoiceOutputMenu({ size }: { size: number }) {
  const { t } = useTranslation();
  const [outputs, setOutputs] = useState<AudioOutput[]>([]);
  // Read on every opening: headsets come and go.
  const refresh = useCallback((open: boolean) => {
    if (open) setOutputs(getAudioOutputs());
  }, []);
  const buttonStyle = [styles.button, { width: size, height: size }];
  return (
    <DropdownMenu onOpenChange={refresh}>
      <DropdownMenuTrigger
        accessibilityRole="button"
        accessibilityLabel={t("realtimeVoice.actions.audioOutput")}
        style={buttonStyle}
      >
        <OutputIcon strokeWidth={2.5} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="end"
        sheetTitle={t("realtimeVoice.actions.audioOutput")}
      >
        {outputs.map((output) => (
          <OutputItem key={output.id} output={output} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: {
    borderRadius: theme.borderRadius.full,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.surface0,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
}));
