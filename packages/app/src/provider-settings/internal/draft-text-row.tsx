import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { toErrorMessage } from "@/utils/error-messages";
import {
  type TextDraft,
  finishSecretSave,
  followHostValue,
  openTextDraft,
  typeText,
} from "./text-draft";

interface DraftTextRowProps {
  label: string;
  hint?: string;
  labelAccessory?: ReactNode;
  /** What the host holds. A secret is never read back, so its value stays empty. */
  value: string;
  placeholder?: string;
  secret?: boolean;
  /** An empty draft cannot be saved. */
  required?: boolean;
  onSave: (value: string) => Promise<void>;
  /** A secret's Clear, enabled while the host holds one. */
  clear?: { enabled: boolean; run: () => Promise<void> };
  testID?: string;
}

/**
 * A text setting that is written when the user saves it, not as they type. It follows the host's
 * value whenever that changes, and keeps the draft with the reason when a write fails.
 */
export function DraftTextRow({
  label,
  hint,
  labelAccessory,
  value,
  placeholder,
  secret = false,
  required = false,
  onSave,
  clear,
  testID,
}: DraftTextRowProps) {
  const [draft, setDraft] = useState(() => openTextDraft(value));
  const [busy, setBusy] = useState<"save" | "clear" | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (draft.hostValue !== value) setDraft(followHostValue(draft, value));
  const type = useCallback((text: string) => setDraft((current) => typeText(current, text)), []);
  const next = draft.text.trim();
  const changed = secret ? next !== "" : next !== value;
  const canSave = changed && !(required && next === "") && busy === null;

  const write = useCallback((kind: "save" | "clear", run: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    void run()
      .catch((failure: unknown) => setError(toErrorMessage(failure)))
      .finally(() => setBusy(null));
  }, []);
  const save = useCallback(() => {
    if (!canSave) return;
    write("save", async () => {
      await onSave(next);
      if (secret) setDraft((current) => finishSecretSave(current, next));
    });
  }, [canSave, next, onSave, secret, write]);
  const clearRun = clear?.run;
  const clearValue = useCallback(() => {
    if (clearRun) write("clear", clearRun);
  }, [clearRun, write]);

  return (
    <SettingsRow
      label={label}
      labelAccessory={labelAccessory}
      hint={hint}
      error={error}
      controlLayout="stacked"
      testID={testID}
    >
      <DraftTextControls
        label={label}
        draft={draft}
        placeholder={placeholder}
        secret={secret}
        type={type}
        save={save}
        canSave={canSave}
        busy={busy}
        clearEnabled={clear?.enabled}
        onClear={clear ? clearValue : undefined}
      />
    </SettingsRow>
  );
}

export function DraftTextControls({
  label,
  draft,
  placeholder,
  secret = false,
  type,
  save,
  canSave,
  busy,
  clearEnabled,
  onClear,
}: {
  label: string;
  draft: TextDraft;
  placeholder?: string;
  secret?: boolean;
  type: (text: string) => void;
  save: () => void;
  canSave: boolean;
  busy: "save" | "clear" | null;
  clearEnabled?: boolean;
  onClear?: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.control}>
      <View style={styles.input}>
        <FormTextInput
          initialValue={draft.text}
          resetKey={draft.revision}
          onChangeText={type}
          onSubmitEditing={save}
          placeholder={placeholder}
          secureTextEntry={secret}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={label}
        />
      </View>
      {/* Save comes last, so it sits on the same rail in every row, with or without Clear. */}
      {onClear ? (
        <Button
          variant="ghost"
          onPress={onClear}
          disabled={!clearEnabled || busy !== null}
          loading={busy === "clear"}
          accessibilityLabel={t("settings.providers.instance.clearField", { label })}
        >
          {t("settings.providers.instance.clear")}
        </Button>
      ) : null}
      <Button
        variant="outline"
        onPress={save}
        disabled={!canSave}
        loading={busy === "save"}
        accessibilityLabel={t("settings.providers.instance.saveField", { label })}
      >
        {t("common.actions.save")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  control: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  input: {
    flex: 1,
    minWidth: 0,
  },
}));
