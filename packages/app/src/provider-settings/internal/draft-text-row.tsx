import { useCallback, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";

import {
  type TextDraft,
  type FieldEdit,
  writeEdit,
  followHostValue,
  openTextDraft,
  typeText,
} from "./text-draft";

interface DraftTextRowProps {
  children?: ReactNode;
  error?: string;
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
export function DraftTextRow(props: DraftTextRowProps) {
  const [edit, update] = useState<FieldEdit<"save" | "clear">>({});
  const draft = edit.draft ?? openTextDraft(props.value);
  if (draft.hostValue !== props.value)
    update({ ...edit, draft: followHostValue(draft, props.value) });
  const setDraft = useCallback(
    (change: (current: TextDraft) => TextDraft) =>
      update((current) => ({
        ...current,
        draft: change(current.draft ?? openTextDraft(props.value)),
      })),
    [props.value],
  );
  const save = useCallback(
    (next: string) => {
      void writeEdit(update, "save", draft, () => props.onSave(next), props.secret);
    },
    [update, draft, props],
  );
  const clearValue = useCallback(() => {
    if (props.clear) void writeEdit(update, "clear", draft, props.clear.run);
  }, [update, draft, props.clear]);
  return (
    <DraftTextEditor
      {...props}
      draft={draft}
      setDraft={setDraft}
      busy={edit.pending?.target}
      error={edit.error}
      onSave={save}
      clearValue={clearValue}
    />
  );
}

export function DraftTextEditor({
  draft,
  setDraft,
  children,
  error,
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
  busy,
  clearValue,
}: Omit<DraftTextRowProps, "onSave"> & {
  draft: TextDraft;
  setDraft: (change: (current: TextDraft) => TextDraft) => void;
  busy?: "save" | "clear";
  onSave: (value: string) => void;
  clearValue?: () => void;
}) {
  const { t } = useTranslation();
  const type = useCallback(
    (text: string) => setDraft((current) => typeText(current, text, busy === "save")),
    [busy, setDraft],
  );
  const next = draft.text.trim();
  const changed = secret ? next !== "" : next !== value;
  const canSave = changed && !(required && next === "") && !busy;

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
        {clear ? (
          <Button
            variant="ghost"
            onPress={clearValue}
            disabled={!clear.enabled || !!busy}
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
