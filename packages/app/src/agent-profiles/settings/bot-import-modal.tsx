import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { useFilePicker } from "@/hooks/use-file-picker";
import { decodeUtf8 } from "@/utils/decode-utf8";
import { generateAgentProfileId } from "../internal/profile-id";
import { BOT_FILE_EXTENSION, botImportErrorKey } from "../internal/bot-workshop";
import { createBotImportModel, type BotImportFormState } from "../internal/bot-operation-models";
import { useBotOperationModel } from "../internal/use-bot-operation-model";
import { BotModalBody, BotModalFooter, useBotSheetHeader } from "./bot-modal-chrome";

export function BotImportModal({
  visible,
  existingBots,
  onClose,
  onImport,
}: {
  visible: boolean;
  existingBots: readonly AgentProfile[];
  onClose: () => void;
  onImport: (bot: AgentProfile) => void | Promise<void>;
}): ReactElement | null {
  if (!visible) return null;
  return (
    <BotImportForm
      key={existingBots.map((bot) => bot.id).join(",")}
      existingBots={existingBots}
      onClose={onClose}
      onImport={onImport}
    />
  );
}

function BotImportForm({
  existingBots,
  onClose,
  onImport,
}: {
  existingBots: readonly AgentProfile[];
  onClose: () => void;
  onImport: (bot: AgentProfile) => void | Promise<void>;
}): ReactElement {
  const { t } = useTranslation();
  const { pickFiles } = useFilePicker();
  const { model, state } = useBotOperationModel<
    BotImportFormState,
    ReturnType<typeof createBotImportModel>
  >(() =>
    createBotImportModel({
      existingBots,
      createId: generateAgentProfileId,
      onImport: async (bot) => onImport(bot),
    }),
  );
  const [inputRevision, setInputRevision] = useState(0);
  const [conflict, setConflict] = useState(false);
  const pending = state.status === "pending";
  const header = useBotSheetHeader(t("botEnhancements.workshop.importTitle"));

  const finishImport = useCallback(
    async (text?: string) => {
      const parsed = await model.importText(text);
      if (!parsed) return;
      setConflict(parsed.idChanged);
      onClose();
    },
    [model, onClose],
  );
  const handleImport = useCallback(() => void finishImport(), [finishImport]);
  const chooseFile = useCallback(async () => {
    try {
      const file = (await pickFiles())?.[0];
      if (!file) return;
      if (!file.fileName.endsWith(BOT_FILE_EXTENSION)) {
        model.setInvalidFile();
        return;
      }
      const text = decodeUtf8(await file.readBytes());
      model.setJson(text);
      setInputRevision((revision) => revision + 1);
      setConflict(false);
      await finishImport(text);
    } catch (error) {
      model.setError(error);
    }
  }, [finishImport, model, pickFiles]);
  const handleChooseFile = useCallback(() => void chooseFile(), [chooseFile]);
  const handleJsonChange = useCallback(
    (value: string) => {
      model.setJson(value);
      setConflict(false);
    },
    [model],
  );
  const errorMessage = state.errorCode ? t(botImportErrorKey(state.errorCode)) : null;
  const footer = useMemo(
    () => (
      <BotModalFooter
        confirmLabel={t("botEnhancements.workshop.importAction")}
        onCancel={onClose}
        onConfirm={handleImport}
        pending={pending}
        canConfirm={Boolean(state.json.trim())}
        confirmTestID="bot-import-submit"
      />
    ),
    [handleImport, onClose, pending, state.json, t],
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      footer={footer}
      testID="bot-import-modal"
    >
      <BotModalBody>
        <Button variant="outline" onPress={handleChooseFile} disabled={pending}>
          {t("botEnhancements.workshop.chooseFile")}
        </Button>
        <Field label={t("botEnhancements.workshop.importJson")}>
          <FormTextInput
            initialValue={state.json}
            resetKey={inputRevision}
            onChangeText={handleJsonChange}
            placeholder={t("botEnhancements.workshop.importJsonPlaceholder")}
            multiline
            numberOfLines={10}
            editable={!pending}
            testID="bot-import-json"
          />
        </Field>
        {conflict ? (
          <Text style={styles.notice}>{t("botEnhancements.workshop.idConflict")}</Text>
        ) : null}
        {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  notice: { color: theme.colors.statusWarning, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
