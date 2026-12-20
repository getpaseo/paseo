import { useCallback, useMemo, type ReactElement } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useBotApi } from "../internal/bot-api";
import { openSaveRuleForm, type SaveRuleFormState } from "../internal/bot-operation-models";
import { useBotOperationModel } from "../internal/use-bot-operation-model";
import { BotModalFooter, BotModalBody, useBotSheetHeader } from "./bot-modal-chrome";

const styles = StyleSheet.create((theme) => ({
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));

export function BotSaveRuleModal({
  serverId,
  visible,
  bot,
  projectId,
  initialRule,
  onClose,
}: {
  serverId: string;
  visible: boolean;
  bot: AgentProfile;
  projectId?: string;
  initialRule?: string;
  onClose: () => void;
}): ReactElement | null {
  const api = useBotApi(serverId);
  if (!visible || !api) return null;
  return (
    <BotSaveRuleForm
      key={`${bot.id}:${projectId ?? "bot"}:${initialRule ?? ""}`}
      api={api}
      bot={bot}
      projectId={projectId}
      initialRule={initialRule}
      onClose={onClose}
    />
  );
}

function BotSaveRuleForm({
  api,
  bot,
  projectId,
  initialRule,
  onClose,
}: {
  api: NonNullable<ReturnType<typeof useBotApi>>;
  bot: AgentProfile;
  projectId?: string;
  initialRule?: string;
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const { model, state } = useBotOperationModel<
    SaveRuleFormState,
    ReturnType<typeof openSaveRuleForm>
  >(() => openSaveRuleForm({ bot, ...(projectId ? { projectId } : {}), initialRule, api }));
  const save = useCallback(async () => {
    if (await model.save()) onClose();
  }, [model, onClose]);
  const pending = state.status === "pending";
  const header = useBotSheetHeader(t("botEnhancements.sop.saveRuleTitle"));
  const handleSave = useCallback(() => void save(), [save]);
  const footer = useMemo(
    () => (
      <BotModalFooter
        confirmLabel={t("botEnhancements.sop.save")}
        onCancel={onClose}
        onConfirm={handleSave}
        pending={pending}
        canConfirm={state.canSubmit}
        confirmTestID="bot-save-rule-submit"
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
      testID="bot-save-rule-modal"
    >
      <BotModalBody>
        <Field label={t("botEnhancements.sop.rule")}>
          <FormTextInput
            initialValue={state.rule}
            onChangeText={model.setRule}
            multiline
            numberOfLines={5}
            editable={!pending}
            testID="bot-save-rule-input"
          />
        </Field>
        {projectId ? (
          <Field label={t("botEnhancements.sop.destination")}>
            <SegmentedControl
              options={[
                { value: "bot", label: t("botEnhancements.sop.botInstructions") },
                { value: "project", label: t("botEnhancements.sop.projectMemory") },
              ]}
              value={state.destination}
              onValueChange={model.setDestination}
              fill
            />
          </Field>
        ) : null}
        {state.errorCode ? (
          <Text style={styles.error}>{t("botEnhancements.sop.saveError")}</Text>
        ) : null}
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}
