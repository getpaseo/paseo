import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";

export interface DraftTextProps {
  label: string;
  /** Controlled draft value shown in the input. */
  value: string;
  resetKey: number;
  placeholder?: string;
  secret?: boolean;
  disabled?: boolean;
  onChangeText: (text: string) => void;
  /** A secret's Clear / Undo action, wired into the Settings card draft. */
  clear?: {
    stored: boolean;
    pendingClear: boolean;
    onClear: () => void;
    onUndoClear: () => void;
  };
}

/** A text or secret setting on a row of its own, under its label. */
export function DraftTextRow({ hint, ...field }: DraftTextProps & { hint?: string }) {
  const { t } = useTranslation();
  const effectiveHint = field.clear?.pendingClear
    ? t("settings.providers.instance.willClearOnSave")
    : hint;
  return (
    <SettingsRow label={field.label} hint={effectiveHint} controlLayout="stacked">
      <View style={styles.line}>
        <DraftTextControls {...field} />
      </View>
    </SettingsRow>
  );
}

/**
 * The input (and Clear/Undo for secrets) of a draft text setting. Changes stay local until the
 * Settings card's explicit Save button commits the whole form.
 */
export function DraftTextControls({
  label,
  value,
  resetKey,
  placeholder,
  secret = false,
  disabled = false,
  onChangeText,
  clear,
}: DraftTextProps) {
  const { t } = useTranslation();
  const pendingClear = clear?.pendingClear === true;
  return (
    <>
      <View style={styles.input}>
        <FormTextInput
          initialValue={value}
          resetKey={resetKey}
          editable={!disabled}
          onChangeText={onChangeText}
          placeholder={placeholder}
          secureTextEntry={secret}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={label}
        />
      </View>
      {clear ? (
        <View style={styles.actions}>
          {pendingClear ? (
            <Button
              variant="ghost"
              onPress={clear.onUndoClear}
              disabled={disabled}
              accessibilityLabel={t("settings.providers.instance.undoClearField", { label })}
            >
              {t("settings.providers.instance.undo")}
            </Button>
          ) : (
            <Button
              variant="ghost"
              onPress={clear.onClear}
              disabled={!clear.stored || disabled}
              accessibilityLabel={t("settings.providers.instance.clearField", { label })}
            >
              {t("settings.providers.instance.clear")}
            </Button>
          )}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  line: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  input: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: theme.spacing[24],
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginLeft: "auto",
  },
}));
