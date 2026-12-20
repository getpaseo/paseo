import { useCallback, useEffect, useMemo, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentProfile, BotTrigger, BotTriggerInput } from "@getpaseo/client";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { SettingsAddRow, SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { Switch } from "@/components/ui/switch";
import { useBotApi } from "../internal/bot-api";
import { openBotTriggersModel, type TriggerFormState } from "../internal/bot-operation-models";
import { useBotOperationModel } from "../internal/use-bot-operation-model";
import { BotModalBody, BotModalFooter, useBotSheetHeader } from "./bot-modal-chrome";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);

type TriggerModel = ReturnType<typeof openBotTriggersModel>;

function TriggerEditor({
  editing,
  pending,
  model,
}: {
  editing: BotTriggerInput;
  pending: boolean;
  model: TriggerModel;
}): ReactElement {
  const { t } = useTranslation();
  const setWatchPath = useCallback(
    (watchPath: string) => model.updateEditing({ watchPath }),
    [model],
  );
  const setGlob = useCallback((glob: string) => model.updateEditing({ glob }), [model]);
  const setDebounce = useCallback(
    (value: string) => model.updateEditing({ debounceMs: Number(value) || 0 }),
    [model],
  );
  const setPrompt = useCallback(
    (promptTemplate: string) => model.updateEditing({ promptTemplate }),
    [model],
  );
  const setEnabled = useCallback((enabled: boolean) => model.updateEditing({ enabled }), [model]);
  const save = useCallback(() => void model.save(), [model]);
  return (
    <SettingsCard key={editing.id ?? "new"}>
      <View style={styles.editor}>
        <Field label={t("botEnhancements.triggers.watchPath")}>
          <FormTextInput
            initialValue={editing.watchPath}
            onChangeText={setWatchPath}
            editable={!pending}
          />
        </Field>
        <Field label={t("botEnhancements.triggers.glob")}>
          <FormTextInput
            initialValue={editing.glob ?? ""}
            onChangeText={setGlob}
            editable={!pending}
          />
        </Field>
        <Field label={t("botEnhancements.triggers.debounceMs")}>
          <FormTextInput
            initialValue={String(editing.debounceMs ?? 1000)}
            onChangeText={setDebounce}
            keyboardType="numeric"
            editable={!pending}
          />
        </Field>
        <Field label={t("botEnhancements.triggers.promptTemplate")}>
          <FormTextInput
            initialValue={editing.promptTemplate}
            onChangeText={setPrompt}
            editable={!pending}
            multiline
            numberOfLines={4}
          />
        </Field>
        <SettingsRow label={t("botEnhancements.triggers.enabled")}>
          <Switch value={editing.enabled !== false} onValueChange={setEnabled} disabled={pending} />
        </SettingsRow>
        <View style={styles.editorActions}>
          <Button variant="ghost" onPress={model.cancelEdit} disabled={pending}>
            {t("common.actions.cancel")}
          </Button>
          <Button variant="default" loading={pending} onPress={save} testID="bot-trigger-save">
            {t("botEnhancements.triggers.save")}
          </Button>
        </View>
      </View>
    </SettingsCard>
  );
}

function TriggerRow({
  trigger,
  pending,
  model,
}: {
  trigger: BotTrigger;
  pending: boolean;
  model: TriggerModel;
}): ReactElement {
  const { t } = useTranslation();
  const edit = useCallback(() => model.startEdit(trigger), [model, trigger]);
  const remove = useCallback(() => void model.remove(trigger.id), [model, trigger.id]);
  return (
    <SettingsRow label={trigger.watchPath} hint={trigger.promptTemplate}>
      <View style={styles.triggerActions}>
        <Button variant="ghost" size="sm" onPress={edit}>
          {t("botEnhancements.triggers.edit")}
        </Button>
        <Button variant="ghost" size="sm" disabled={pending} onPress={remove}>
          {t("botEnhancements.triggers.delete")}
        </Button>
      </View>
    </SettingsRow>
  );
}

export function BotTriggersModal({
  serverId,
  visible,
  bot,
  projectId,
  onClose,
  onSchedule,
}: {
  serverId: string;
  visible: boolean;
  bot: AgentProfile;
  projectId?: string;
  onClose: () => void;
  onSchedule: (bot: AgentProfile) => void;
}): ReactElement | null {
  const api = useBotApi(serverId);
  if (!visible || !api) return null;
  return (
    <BotTriggersContent
      key={`${bot.id}:${projectId ?? "all"}`}
      api={api}
      bot={bot}
      projectId={projectId}
      onClose={onClose}
      onSchedule={onSchedule}
    />
  );
}

function BotTriggersContent({
  api,
  bot,
  projectId,
  onClose,
  onSchedule,
}: {
  api: NonNullable<ReturnType<typeof useBotApi>>;
  bot: AgentProfile;
  projectId?: string;
  onClose: () => void;
  onSchedule: (bot: AgentProfile) => void;
}): ReactElement {
  const { t } = useTranslation();
  const { model, state } = useBotOperationModel<TriggerFormState, TriggerModel>(() =>
    openBotTriggersModel({ botId: bot.id, projectId, api }),
  );
  useEffect(() => {
    void model.load();
  }, [model]);
  const pending = state.status === "pending";
  const editing = state.editing;
  const errorMessage = state.errorCode
    ? t(`botEnhancements.triggers.${state.errorCode}Error`)
    : null;
  const header = useBotSheetHeader(t("botEnhancements.triggers.title"), bot.name);
  const schedule = useCallback(() => onSchedule(bot), [bot, onSchedule]);
  const footer = useMemo(
    () => (
      <BotModalFooter
        cancelLabel={t("common.actions.close")}
        confirmLabel={t("botEnhancements.triggers.schedule")}
        onCancel={onClose}
        onConfirm={schedule}
        pending={pending}
        confirmTestID="bot-schedule"
      />
    ),
    [onClose, pending, schedule, t],
  );
  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      footer={footer}
      desktopMaxWidth={600}
      testID="bot-triggers-modal"
    >
      <BotModalBody>
        {pending ? <ThemedLoadingSpinner size="small" uniProps={mutedIconColorMapping} /> : null}
        {errorMessage ? <Text style={styles.error}>{errorMessage}</Text> : null}
        {editing ? (
          <TriggerEditor editing={editing} pending={pending} model={model} />
        ) : (
          <SettingsCard>
            {state.triggers.length === 0 ? (
              <SettingsRow label={t("botEnhancements.triggers.empty")} />
            ) : (
              state.triggers.map((trigger) => (
                <TriggerRow key={trigger.id} trigger={trigger} pending={pending} model={model} />
              ))
            )}
            <SettingsAddRow label={t("botEnhancements.triggers.add")} onPress={model.startCreate} />
          </SettingsCard>
        )}
      </BotModalBody>
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  editor: { padding: theme.spacing[3], gap: theme.spacing[3] },
  editorActions: { flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  triggerActions: { flexDirection: "row", alignItems: "center" },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
