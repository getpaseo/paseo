import { useCallback, useMemo, type ReactElement } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProfile } from "@getpaseo/client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { useBotApi } from "../internal/bot-api";
import { openBotHandoffForm, type BotHandoffFormState } from "../internal/bot-operation-models";
import { useBotOperationModel } from "../internal/use-bot-operation-model";
import { BotModalBody, BotModalFooter, useBotSheetHeader } from "./bot-modal-chrome";

export function BotHandoffModal({
  serverId,
  visible,
  sourceAgentId,
  sourceWorkspaceId,
  sourceBotId,
  bots,
  onClose,
}: {
  serverId: string;
  visible: boolean;
  sourceAgentId: string;
  sourceWorkspaceId?: string;
  sourceBotId?: string;
  bots: readonly AgentProfile[];
  onClose: () => void;
}): ReactElement | null {
  const api = useBotApi(serverId);
  const targets = useMemo(
    () => bots.filter((bot) => bot.id !== sourceBotId && bot.locked !== true),
    [bots, sourceBotId],
  );
  if (!visible || !api) return null;
  return (
    <BotHandoffForm
      key={`${sourceAgentId}:${targets.map((bot) => bot.id).join(",")}`}
      api={api}
      serverId={serverId}
      sourceAgentId={sourceAgentId}
      sourceWorkspaceId={sourceWorkspaceId}
      bots={targets}
      onClose={onClose}
    />
  );
}

function BotHandoffForm({
  api,
  serverId,
  sourceAgentId,
  sourceWorkspaceId,
  bots,
  onClose,
}: {
  api: NonNullable<ReturnType<typeof useBotApi>>;
  serverId: string;
  sourceAgentId: string;
  sourceWorkspaceId?: string;
  bots: readonly AgentProfile[];
  onClose: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const { model, state } = useBotOperationModel<
    BotHandoffFormState,
    ReturnType<typeof openBotHandoffForm>
  >(() => openBotHandoffForm({ sourceAgentId, bots, api }));
  const options = useMemo<SelectFieldOption<string>[]>(
    () => bots.map((bot) => ({ id: bot.id, value: bot.id, label: bot.name })),
    [bots],
  );
  const selectedBot = bots.find((bot) => bot.id === state.targetBotId) ?? null;
  const selectedDisplay = useMemo(
    () => (selectedBot ? { label: selectedBot.name } : null),
    [selectedBot],
  );
  const submit = useCallback(async () => {
    const result = await model.submit();
    if (!result) return;
    onClose();
    navigateToAgent({
      serverId,
      agentId: result.agentId,
      workspaceId: result.workspaceId ?? sourceWorkspaceId,
      asTab: true,
    });
  }, [model, onClose, serverId, sourceWorkspaceId]);
  const pending = state.status === "pending";
  const header = useBotSheetHeader(t("botEnhancements.handoff.title"));
  const handleSubmit = useCallback(() => void submit(), [submit]);
  const footer = useMemo(
    () => (
      <BotModalFooter
        confirmLabel={t("botEnhancements.handoff.submit")}
        onCancel={onClose}
        onConfirm={handleSubmit}
        pending={pending}
        canConfirm={state.canSubmit}
        confirmTestID="bot-handoff-submit"
      />
    ),
    [handleSubmit, onClose, pending, state.canSubmit, t],
  );
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      footer={footer}
      testID="bot-handoff-modal"
    >
      <BotModalBody>
        <SelectField
          label={t("botEnhancements.handoff.target")}
          value={state.targetBotId}
          selectedDisplay={selectedDisplay}
          options={options}
          onChange={model.setTargetBotId}
          placeholder={t("botEnhancements.handoff.target")}
          emptyText={t("botEnhancements.handoff.target")}
          disabled={pending}
          searchable={options.length > 6}
        />
        <Field label={t("botEnhancements.handoff.mode")}>
          <SegmentedControl
            options={[
              { value: "same_workspace", label: t("botEnhancements.handoff.sameWorkspace") },
              { value: "new_workspace", label: t("botEnhancements.handoff.newWorkspace") },
            ]}
            value={state.mode}
            onValueChange={model.setMode}
            fill
          />
        </Field>
        <Field label={t("botEnhancements.handoff.summary")}>
          <FormTextInput
            initialValue={state.summary}
            onChangeText={model.setSummary}
            editable={!pending}
            multiline
            numberOfLines={3}
          />
        </Field>
        <Field label={t("botEnhancements.handoff.prompt")}>
          <FormTextInput
            initialValue={state.prompt}
            onChangeText={model.setPrompt}
            editable={!pending}
            multiline
            numberOfLines={4}
          />
        </Field>
        <Field label={t("botEnhancements.handoff.artifacts")}>
          <FormTextInput
            initialValue={state.artifactPathsText}
            onChangeText={model.setArtifactPathsText}
            placeholder={t("botEnhancements.handoff.artifactsPlaceholder")}
            editable={!pending}
            multiline
            numberOfLines={3}
          />
        </Field>
        {state.errorCode ? (
          <Text style={styles.error}>{t("botEnhancements.handoff.error")}</Text>
        ) : null}
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
