import type { AgentProfile, BotLaunchField } from "@getpaseo/protocol/messages";

export interface AgentProfileLaunchFieldDraft {
  id: string;
  label: string;
  type: BotLaunchField["type"];
  placeholder?: string;
  optionsText: string;
  defaultValue?: string;
  required?: boolean;
}

export interface BotProfileFormFields {
  localSkillPaths: string[];
  manualSkillPath: string;
  mcpServers: string[];
  mcpServersInput: string;
  allowedWorkerBots: string[];
  workerBots: AgentProfile[];
  defaultPanel: NonNullable<AgentProfile["defaultPanel"]>;
  launchFields: AgentProfileLaunchFieldDraft[];
  quickPrompts: NonNullable<AgentProfile["quickPrompts"]>;
  projectMemoryEnabled: boolean;
  hasProjectMemoryPreference: boolean;
}

function launchFieldDraft(field: BotLaunchField): AgentProfileLaunchFieldDraft {
  return { ...field, optionsText: (field.options ?? []).join(", ") };
}

export function initialBotProfileFields(
  profile: AgentProfile,
  workerBots: readonly AgentProfile[] | undefined,
): BotProfileFormFields {
  return {
    localSkillPaths: [...(profile.localSkillPaths ?? [])],
    manualSkillPath: "",
    mcpServers: [...(profile.mcpServers ?? [])],
    mcpServersInput: (profile.mcpServers ?? []).join(", "),
    allowedWorkerBots: [...(profile.allowedWorkerBots ?? [])],
    workerBots: (workerBots ?? []).filter((bot) => bot.id !== profile.id),
    defaultPanel: profile.defaultPanel ?? "none",
    launchFields: (profile.launchFields ?? []).map(launchFieldDraft),
    quickPrompts: (profile.quickPrompts ?? []).map((prompt) => Object.assign({}, prompt)),
    projectMemoryEnabled: profile.projectMemoryEnabled ?? true,
    hasProjectMemoryPreference: profile.projectMemoryEnabled !== undefined,
  };
}

function launchFieldValue(
  field: AgentProfileLaunchFieldDraft,
): BotLaunchField & { optionsText?: undefined } {
  const options = field.optionsText.trim()
    ? [
        ...new Set(
          field.optionsText
            .split(/[\n,]/)
            .map((entry) => entry.trim())
            .filter(Boolean),
        ),
      ]
    : undefined;
  return Object.assign({}, field, {
    label: field.label.trim(),
    ...(options ? { options } : {}),
    optionsText: undefined,
  });
}

export function botProfileSubmitFields(
  state: BotProfileFormFields,
  includeIncomplete: boolean,
): Partial<AgentProfile> {
  return {
    ...(includeIncomplete || state.localSkillPaths.length > 0
      ? { localSkillPaths: [...state.localSkillPaths] }
      : {}),
    ...(includeIncomplete || state.mcpServers.length > 0
      ? { mcpServers: [...state.mcpServers] }
      : {}),
    ...(includeIncomplete || state.allowedWorkerBots.length > 0
      ? { allowedWorkerBots: [...state.allowedWorkerBots] }
      : {}),
    ...(includeIncomplete || state.defaultPanel !== "none"
      ? { defaultPanel: state.defaultPanel }
      : {}),
    ...(includeIncomplete || state.launchFields.length > 0
      ? { launchFields: state.launchFields.map(launchFieldValue) }
      : {}),
    ...(includeIncomplete || state.quickPrompts.length > 0
      ? {
          quickPrompts: state.quickPrompts.map((prompt) =>
            Object.assign({}, prompt, {
              label: prompt.label.trim(),
              prompt: prompt.prompt.trim(),
            }),
          ),
        }
      : {}),
    ...(includeIncomplete || state.hasProjectMemoryPreference
      ? { projectMemoryEnabled: state.projectMemoryEnabled }
      : {}),
  };
}
