import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { toErrorMessage } from "@/utils/error-messages";
import { finishSecretSave, followHostValue, openTextDraft, typeText } from "./text-draft";

export interface DraftTextProps {
  label: string;
  /** What the host holds. A secret is never read back, so its value stays empty. */
  value: string;
  placeholder?: string;
  secret?: boolean;
  onSave: (value: string) => Promise<void>;
  /** A secret's Clear, enabled while the host holds one. */
  clear?: { enabled: boolean; run: () => Promise<void> };
}

/** A text setting on a row of its own, under its label. */
export function DraftTextRow({ hint, ...field }: DraftTextProps & { hint?: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <SettingsRow label={field.label} hint={hint} error={error} controlLayout="stacked">
      <View style={styles.line}>
        <DraftTextControls {...field} onError={setError} />
      </View>
    </SettingsRow>
  );
}

/**
 * The input and buttons of a text setting, written when the user saves it, not as they type. It
 * follows the host's value whenever that changes, and keeps the draft when a write fails. The line
 * that holds it wraps the buttons under the input when both do not fit.
 */
export function DraftTextControls({
  label,
  value,
  placeholder,
  secret = false,
  onSave,
  clear,
  onError,
}: DraftTextProps & { onError: (message: string | null) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => openTextDraft(value));
  const [busy, setBusy] = useState<"save" | "clear" | null>(null);
  if (draft.hostValue !== value) setDraft(followHostValue(draft, value));
  // Controls that have left the screen report nothing: their line may already show newer ones.
  const onScreen = useRef(false);
  useLayoutEffect(() => {
    onScreen.current = true;
    return () => {
      onScreen.current = false;
    };
  }, []);
  const type = useCallback((text: string) => setDraft((current) => typeText(current, text)), []);
  const next = draft.text.trim();
  const changed = secret ? next !== "" : next !== value;
  const canSave = changed && busy === null;

  const write = useCallback(
    (kind: "save" | "clear", run: () => Promise<void>) => {
      setBusy(kind);
      onError(null);
      void run()
        .catch((failure: unknown) => {
          if (onScreen.current) onError(toErrorMessage(failure));
        })
        .finally(() => setBusy(null));
    },
    [onError],
  );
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
    <>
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
      <View style={styles.actions}>
        {clear ? (
          <Button
            variant="ghost"
            onPress={clearValue}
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
    // Narrower than this and the buttons take the next line.
    minWidth: theme.spacing[24],
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginLeft: "auto",
  },
}));
