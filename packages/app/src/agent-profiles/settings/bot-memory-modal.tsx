import { useCallback, useEffect, useMemo, type ReactElement } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { useBotApi } from "../internal/bot-api";
import { openBotMemoryForm, type BotMemoryFormState } from "../internal/bot-operation-models";
import { useBotOperationModel } from "../internal/use-bot-operation-model";
import { BotModalBody, BotModalFooter, useBotSheetHeader } from "./bot-modal-chrome";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

export function BotMemoryModal({
  serverId,
  visible,
  botId,
  botName,
  projectId,
  projectName,
  onClose,
}: {
  serverId: string;
  visible: boolean;
  botId: string;
  botName: string;
  projectId?: string;
  projectName?: string;
  onClose: () => void;
}): ReactElement | null {
  const api = useBotApi(serverId);
  if (!visible || !api) return null;
  return (
    <BotMemoryForm
      key={`${botId}:${projectId ?? "bot"}`}
      api={api}
      botId={botId}
      botName={botName}
      projectId={projectId}
      projectName={projectName}
      onClose={onClose}
    />
  );
}

function BotMemoryForm({
  api,
  botId,
  botName,
  projectId,
  projectName,
  onClose,
}: {
  api: NonNullable<ReturnType<typeof useBotApi>>;
  botId: string;
  botName: string;
  projectId?: string;
  projectName?: string;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const { model, state } = useBotOperationModel<
    BotMemoryFormState,
    ReturnType<typeof openBotMemoryForm>
  >(() => openBotMemoryForm({ botId, ...(projectId ? { projectId } : {}), api }));
  useEffect(() => {
    void model.load();
  }, [model]);
  const save = useCallback(async () => {
    if (await model.save()) onClose();
  }, [model, onClose]);
  const pending = state.status === "pending";
  const title = projectId
    ? `${botName} · ${projectName ?? projectId}`
    : `${botName} · ${t("botEnhancements.memory.botMemory")}`;
  const header = useBotSheetHeader(t("botEnhancements.memory.title"), title);
  const handleSave = useCallback(() => void save(), [save]);
  const errorMessage = state.errorCode ? t(`botEnhancements.memory.${state.errorCode}Error`) : null;
  const footer = useMemo(
    () => (
      <BotModalFooter
        confirmLabel={t("botEnhancements.memory.save")}
        onCancel={onClose}
        onConfirm={handleSave}
        pending={pending}
        canConfirm={state.canSubmit}
        confirmTestID="bot-memory-save"
      />
    ),
    [handleSave, onClose, pending, state.canSubmit, t],
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      footer={footer}
      desktopMaxWidth={560}
      testID="bot-memory-modal"
    >
      <BotModalBody>
        {pending ? <ThemedLoadingSpinner size="small" uniProps={mutedIconColorMapping} /> : null}
        <Field label={t("botEnhancements.memory.content")}>
          <FormTextInput
            initialValue={state.content}
            resetKey={state.loadRevision}
            onChangeText={model.setContent}
            placeholder={t("botEnhancements.memory.placeholder")}
            multiline
            numberOfLines={12}
            editable={!pending}
            testID="bot-memory-content"
          />
        </Field>
        {state.status === "success" && state.updatedAt ? (
          <Text style={styles.success}>{t("botEnhancements.memory.saved")}</Text>
        ) : null}
        {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  success: { color: theme.colors.statusSuccess, fontSize: theme.fontSize.sm },
}));
