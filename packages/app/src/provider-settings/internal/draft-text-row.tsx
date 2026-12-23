import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { toErrorMessage } from "@/utils/error-messages";
import {
  finishSecretSave,
  followHostValue,
  openTextDraft,
  readInputKey,
  typeText,
  type TextDraft,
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
  const type = useCallback(
    (text: string) => setDraft((current) => typeText(current, text, busy === "save")),
    [busy],
  );

  const write = useCallback((kind: "save" | "clear", run: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    void run()
      .catch((failure: unknown) => {
        setDraft((current) => typeText(current, current.text));
        setError(toErrorMessage(failure));
      })
      .finally(() => setBusy(null));
  }, []);
  const save = useCallback(
    (next: string) =>
      write("save", async () => {
        await onSave(next);
        if (secret) setDraft((current) => finishSecretSave(current, next));
      }),
    [onSave, secret, write],
  );
  const clearAction = useMemo(
    () => clear && { enabled: clear.enabled, onPress: () => write("clear", clear.run) },
    [clear, write],
  );

  return (
    <DraftTextEditor
      label={label}
      hint={hint}
      labelAccessory={labelAccessory}
      placeholder={placeholder}
      secret={secret}
      required={required}
      draft={draft}
      busy={busy}
      error={error}
      onType={type}
      onSave={save}
      clear={clearAction}
      testID={testID}
    />
  );
}

interface DraftTextEditorProps {
  label: string;
  hint?: string;
  labelAccessory?: ReactNode;
  placeholder?: string;
  secret?: boolean;
  /** An empty draft cannot be saved. */
  required?: boolean;
  draft: TextDraft;
  /** The write in progress. */
  busy: "save" | "clear" | null;
  error?: string | null;
  onType: (text: string) => void;
  /** Receives the trimmed text, only when there is something to save. */
  onSave: (value: string) => void;
  clear?: { enabled: boolean; onPress: () => void };
  /** A control above the input. */
  children?: ReactNode;
  testID?: string;
}

/** The row itself: it draws a draft and reports what the user does to it. */
export function DraftTextEditor({
  label,
  hint,
  labelAccessory,
  placeholder,
  secret = false,
  required = false,
  draft,
  busy,
  error,
  onType,
  onSave,
  clear,
  children,
  testID,
}: DraftTextEditorProps) {
  const { t } = useTranslation();
  const next = draft.text.trim();
  const changed = secret ? next !== "" : next !== draft.hostValue;
  const canSave = changed && !(required && next === "") && busy === null;
  const save = useCallback(() => {
    if (canSave) onSave(next);
  }, [canSave, next, onSave]);

  return (
    <SettingsRow
      label={label}
      labelAccessory={labelAccessory}
      hint={hint}
      error={error}
      controlLayout="stacked"
      testID={testID}
    >
      {children}
      <View style={styles.control}>
        <View style={styles.input}>
          <FormTextInput
            initialValue={draft.text}
            resetKey={readInputKey(draft)}
            onChangeText={onType}
            onSubmitEditing={save}
            placeholder={placeholder}
            secureTextEntry={secret}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={label}
          />
        </View>
        {/* Save comes last, so it sits on the same rail in every row, with or without Clear. */}
        {clear ? (
          <Button
            variant="ghost"
            onPress={clear.onPress}
            disabled={!clear.enabled || busy !== null}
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
    </SettingsRow>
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
