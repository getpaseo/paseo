import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import Plus from "lucide-react-native/icons/plus";
import Trash2 from "lucide-react-native/icons/trash-2";
import { StyleSheet } from "react-native-unistyles";
import type {
  AgentProfile,
  BotDefaultPanel,
  BotLaunchField,
  BotQuickPrompt,
  DiscoveredLocalSkill,
} from "@getpaseo/client";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SelectField, type SelectFieldOption } from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { toErrorMessage } from "@/utils/error-messages";
import { getBotApi } from "../internal/bot-api";
import type {
  AgentProfileFormModel,
  AgentProfileFormState,
  AgentProfileLaunchFieldDraft,
} from "../internal/profile-form-model";

const PANELS: readonly BotDefaultPanel[] = [
  "none",
  "files",
  "diff",
  "browser",
  "terminal",
  "video",
];
const FIELD_TYPES = ["text", "select", "toggle"] as const;

function ToggleRow({
  label,
  selected,
  disabled,
  onToggle,
  testID,
}: {
  label: string;
  selected: boolean;
  disabled: boolean;
  onToggle: () => void;
  testID: string;
}): ReactElement {
  return (
    <CheckboxRow
      checked={selected}
      onToggle={onToggle}
      disabled={disabled}
      accessibilityLabel={label}
      style={styles.checkboxRow}
      testID={testID}
    >
      <Text style={styles.checkboxLabel}>{label}</Text>
    </CheckboxRow>
  );
}

function SkillPathRow({
  path,
  label,
  selected,
  disabled,
  model,
  testID,
}: {
  path: string;
  label: string;
  selected: boolean;
  disabled: boolean;
  model: AgentProfileFormModel;
  testID: string;
}): ReactElement {
  const toggle = useCallback(() => model.toggleLocalSkillPath(path), [model, path]);
  return (
    <ToggleRow
      label={label}
      selected={selected}
      disabled={disabled}
      onToggle={toggle}
      testID={testID}
    />
  );
}

function WorkerBotRow({
  bot,
  selected,
  disabled,
  model,
}: {
  bot: AgentProfile;
  selected: boolean;
  disabled: boolean;
  model: AgentProfileFormModel;
}): ReactElement {
  const toggle = useCallback(() => model.toggleWorkerBot(bot.id), [bot.id, model]);
  return (
    <ToggleRow
      label={bot.name}
      selected={selected}
      disabled={disabled}
      onToggle={toggle}
      testID={`bot-worker-${bot.id}`}
    />
  );
}

function AddButton({
  label,
  disabled,
  onPress,
  testID,
}: {
  label: string;
  disabled: boolean;
  onPress: () => void;
  testID: string;
}): ReactElement {
  return (
    <Button
      variant="ghost"
      size="sm"
      leftIcon={Plus}
      disabled={disabled}
      onPress={onPress}
      testID={testID}
    >
      {label}
    </Button>
  );
}

function RemoveButton({
  label,
  disabled,
  onPress,
  testID,
}: {
  label: string;
  disabled: boolean;
  onPress: () => void;
  testID?: string;
}): ReactElement {
  return (
    <Button
      variant="ghost"
      size="sm"
      leftIcon={Trash2}
      disabled={disabled}
      onPress={onPress}
      accessibilityLabel={label}
      testID={testID}
    />
  );
}

function LaunchFieldEditor({
  field,
  disabled,
  model,
  typeOptions,
}: {
  field: AgentProfileLaunchFieldDraft;
  disabled: boolean;
  model: AgentProfileFormModel;
  typeOptions: SelectFieldOption<BotLaunchField["type"]>[];
}): ReactElement {
  const { t } = useTranslation();
  const remove = useCallback(() => model.removeLaunchField(field.id), [field.id, model]);
  const setLabel = useCallback(
    (label: string) => model.updateLaunchField(field.id, { label }),
    [field.id, model],
  );
  const setType = useCallback(
    (type: BotLaunchField["type"]) => model.updateLaunchField(field.id, { type }),
    [field.id, model],
  );
  const setOptions = useCallback(
    (optionsText: string) => model.updateLaunchField(field.id, { optionsText }),
    [field.id, model],
  );
  const setDefault = useCallback(
    (defaultValue: string) => model.updateLaunchField(field.id, { defaultValue }),
    [field.id, model],
  );
  const setRequired = useCallback(
    (required: boolean) => model.updateLaunchField(field.id, { required }),
    [field.id, model],
  );
  const typeDisplay = useMemo(
    () => ({ label: t(`botEnhancements.form.fieldTypes.${field.type}`) }),
    [field.type, t],
  );
  return (
    <SettingsCard>
      <View style={styles.editorCard}>
        <View style={styles.editorHeading}>
          <Text style={styles.editorTitle}>{field.label || field.id}</Text>
          <RemoveButton
            label={t("botEnhancements.form.removeField")}
            disabled={disabled}
            onPress={remove}
            testID={`bot-remove-launch-${field.id}`}
          />
        </View>
        <FormTextInput
          initialValue={field.label}
          onChangeText={setLabel}
          placeholder={t("botEnhancements.form.fieldLabel")}
          editable={!disabled}
          testID={`bot-launch-label-${field.id}`}
        />
        <SelectField
          label={t("botEnhancements.form.fieldType")}
          value={field.type}
          selectedDisplay={typeDisplay}
          options={typeOptions}
          onChange={setType}
          placeholder={t("botEnhancements.form.fieldType")}
          emptyText=""
          disabled={disabled}
          field={false}
        />
        {field.type === "select" ? (
          <FormTextInput
            initialValue={field.optionsText}
            onChangeText={setOptions}
            placeholder={t("botEnhancements.form.fieldOptionsPlaceholder")}
            editable={!disabled}
            accessibilityLabel={t("botEnhancements.form.fieldOptions")}
            testID={`bot-launch-options-${field.id}`}
          />
        ) : null}
        {field.type !== "toggle" ? (
          <FormTextInput
            initialValue={field.defaultValue ?? ""}
            onChangeText={setDefault}
            placeholder={t("botEnhancements.form.defaultValue")}
            editable={!disabled}
            testID={`bot-launch-default-${field.id}`}
          />
        ) : null}
        <SettingsRow label={t("botEnhancements.form.required")}>
          <Switch value={field.required === true} onValueChange={setRequired} disabled={disabled} />
        </SettingsRow>
      </View>
    </SettingsCard>
  );
}

function QuickPromptEditor({
  prompt,
  disabled,
  model,
}: {
  prompt: BotQuickPrompt;
  disabled: boolean;
  model: AgentProfileFormModel;
}): ReactElement {
  const { t } = useTranslation();
  const remove = useCallback(() => model.removeQuickPrompt(prompt.id), [model, prompt.id]);
  const setLabel = useCallback(
    (label: string) => model.updateQuickPrompt(prompt.id, { label }),
    [model, prompt.id],
  );
  const setPrompt = useCallback(
    (text: string) => model.updateQuickPrompt(prompt.id, { prompt: text }),
    [model, prompt.id],
  );
  return (
    <SettingsCard>
      <View style={styles.editorCard}>
        <View style={styles.editorHeading}>
          <Text style={styles.editorTitle}>{prompt.label || prompt.id}</Text>
          <RemoveButton
            label={t("botEnhancements.form.removePrompt")}
            disabled={disabled}
            onPress={remove}
          />
        </View>
        <FormTextInput
          initialValue={prompt.label}
          onChangeText={setLabel}
          placeholder={t("botEnhancements.form.promptLabel")}
          editable={!disabled}
        />
        <FormTextInput
          initialValue={prompt.prompt}
          onChangeText={setPrompt}
          placeholder={t("botEnhancements.form.promptText")}
          editable={!disabled}
          multiline
          numberOfLines={3}
        />
      </View>
    </SettingsCard>
  );
}

function useDiscoveredSkills(serverId: string, enabled: boolean) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  return useFetchQuery({
    queryKey: ["botLocalSkills", serverId],
    dataShape: "value",
    staleTimeMs: 60_000,
    retry: false,
    enabled: enabled && Boolean(client && connected),
    queryFn: async () => {
      const api = getBotApi(client);
      if (!api) throw new Error("Bot enhancements are unavailable");
      const result = await api.skills.discover({});
      if (result.error) throw new Error(result.error);
      return result.skills;
    },
  });
}

export function BotEnhancementFormFields({
  serverId,
  model,
  state,
}: {
  serverId: string;
  model: AgentProfileFormModel;
  state: AgentProfileFormState;
}): ReactElement | null {
  const { t } = useTranslation();
  const supported = useHostFeature(serverId, "botEnhancements");
  const disabled = state.isSubmitting || state.locked;
  const skillsQuery = useDiscoveredSkills(serverId, supported && !state.locked);
  const [skillError, setSkillError] = useState<string | null>(null);
  const discovered = skillsQuery.data ?? [];
  const panelOptions = useMemo<SelectFieldOption<BotDefaultPanel>[]>(
    () =>
      PANELS.map((panel) => ({
        id: panel,
        value: panel,
        label: t(`botEnhancements.form.panelNames.${panel}`),
      })),
    [t],
  );
  const fieldTypeOptions = useMemo<SelectFieldOption<(typeof FIELD_TYPES)[number]>[]>(
    () =>
      FIELD_TYPES.map((type) => ({
        id: type,
        value: type,
        label: t(`botEnhancements.form.fieldTypes.${type}`),
      })),
    [t],
  );
  const panelDisplay = useMemo(
    () => ({ label: t(`botEnhancements.form.panelNames.${state.defaultPanel}`) }),
    [state.defaultPanel, t],
  );
  const setDefaultPanel = useCallback(
    (value: BotDefaultPanel) => model.setDefaultPanel(value),
    [model],
  );

  useEffect(() => {
    if (skillsQuery.error) setSkillError(toErrorMessage(skillsQuery.error));
  }, [skillsQuery.error]);

  const handleDiscover = useCallback(async () => {
    setSkillError(null);
    try {
      const result = await skillsQuery.refetch();
      if (result.error) throw result.error;
    } catch (error) {
      setSkillError(toErrorMessage(error));
    }
  }, [skillsQuery]);
  const discover = useCallback(() => void handleDiscover(), [handleDiscover]);
  const addLaunchField = useMemo(
    () => (
      <AddButton
        label={t("botEnhancements.form.addLaunchField")}
        disabled={disabled}
        onPress={model.addLaunchField}
        testID="bot-add-launch-field"
      />
    ),
    [disabled, model.addLaunchField, t],
  );
  const addQuickPrompt = useMemo(
    () => (
      <AddButton
        label={t("botEnhancements.form.addQuickPrompt")}
        disabled={disabled}
        onPress={model.addQuickPrompt}
        testID="bot-add-quick-prompt"
      />
    ),
    [disabled, model.addQuickPrompt, t],
  );

  if (!supported) return null;

  return (
    <View style={styles.body}>
      <Field label={t("botEnhancements.form.localSkills")}>
        <View style={styles.stack}>
          <Button
            variant="outline"
            size="sm"
            leftIcon={Plus}
            loading={skillsQuery.isFetching}
            disabled={disabled}
            onPress={discover}
            testID="bot-discover-skills"
          >
            {skillsQuery.isFetching
              ? t("botEnhancements.form.discoveringSkills")
              : t("botEnhancements.form.discoverSkills")}
          </Button>
          {skillError ? <Text style={styles.error}>{skillError}</Text> : null}
          <SettingsCard>
            {discovered.length === 0 ? (
              <SettingsRow label={t("botEnhancements.form.noDiscoveredSkills")} />
            ) : (
              discovered.map((skill: DiscoveredLocalSkill) => (
                <SkillPathRow
                  key={skill.path}
                  path={skill.path}
                  label={`${skill.name} · ${skill.path}`}
                  selected={state.localSkillPaths.includes(skill.path)}
                  disabled={disabled}
                  model={model}
                  testID={`bot-local-skill-${skill.name}`}
                />
              ))
            )}
            {state.localSkillPaths.map((path) => (
              <SkillPathRow
                key={path}
                path={path}
                label={path}
                selected
                disabled={disabled}
                model={model}
                testID={`bot-manual-skill-${path}`}
              />
            ))}
          </SettingsCard>
          <View style={styles.inlineFields}>
            <View style={styles.grow}>
              <FormTextInput
                initialValue={state.manualSkillPath}
                onChangeText={model.setManualSkillPath}
                placeholder={t("botEnhancements.form.manualSkillPathPlaceholder")}
                editable={!disabled}
                accessibilityLabel={t("botEnhancements.form.manualSkillPath")}
                testID="bot-manual-skill-path"
              />
            </View>
            <Button
              variant="secondary"
              size="sm"
              leftIcon={Plus}
              disabled={disabled || !state.manualSkillPath.trim()}
              onPress={model.addManualSkillPath}
              testID="bot-add-manual-skill"
            >
              {t("botEnhancements.form.addSkillPath")}
            </Button>
          </View>
        </View>
      </Field>

      <Field label={t("botEnhancements.form.mcpServers")}>
        <FormTextInput
          initialValue={state.mcpServersInput}
          onChangeText={model.setMcpServers}
          placeholder={t("botEnhancements.form.mcpServersPlaceholder")}
          editable={!disabled}
          accessibilityLabel={t("botEnhancements.form.mcpServers")}
          testID="bot-mcp-servers"
        />
      </Field>

      <Field label={t("botEnhancements.form.workerBots")}>
        <SettingsCard>
          {state.workerBots.length === 0 ? (
            <SettingsRow label={t("botEnhancements.form.noWorkerBots")} />
          ) : (
            state.workerBots.map((bot) => (
              <WorkerBotRow
                key={bot.id}
                bot={bot}
                selected={state.allowedWorkerBots.includes(bot.id)}
                disabled={disabled}
                model={model}
              />
            ))
          )}
        </SettingsCard>
      </Field>

      <SelectField
        label={t("botEnhancements.form.defaultPanel")}
        value={state.defaultPanel}
        selectedDisplay={panelDisplay}
        options={panelOptions}
        onChange={setDefaultPanel}
        placeholder={t("botEnhancements.form.defaultPanel")}
        emptyText={t("botEnhancements.form.panelNames.none")}
        disabled={disabled}
        testID="bot-default-panel"
      />

      <Field label={t("botEnhancements.form.launchFields")} trailing={addLaunchField}>
        <View style={styles.stack}>
          {state.launchFields.map((field) => (
            <LaunchFieldEditor
              key={field.id}
              field={field}
              disabled={disabled}
              model={model}
              typeOptions={fieldTypeOptions}
            />
          ))}
        </View>
      </Field>

      <Field label={t("botEnhancements.form.quickPrompts")} trailing={addQuickPrompt}>
        <View style={styles.stack}>
          {state.quickPrompts.map((prompt) => (
            <QuickPromptEditor key={prompt.id} prompt={prompt} disabled={disabled} model={model} />
          ))}
        </View>
      </Field>

      <SettingsCard>
        <SettingsRow label={t("botEnhancements.form.projectMemory")}>
          <Switch
            value={state.projectMemoryEnabled}
            onValueChange={model.setProjectMemoryEnabled}
            disabled={disabled}
            testID="bot-project-memory-enabled"
          />
        </SettingsRow>
      </SettingsCard>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
  stack: { gap: theme.spacing[3] },
  grow: { flex: 1, minWidth: 0 },
  inlineFields: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  checkboxRow: {
    minHeight: 40,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  checkboxLabel: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
  editorCard: { padding: theme.spacing[3], gap: theme.spacing[3] },
  editorHeading: {
    minHeight: 28,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  editorTitle: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
}));
