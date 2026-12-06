import type {
  AgentMode,
  AgentOptionControl,
  AgentProvider,
  AgentSelectOption,
} from "@getpaseo/protocol/agent-types";
import { readToggleOption, type ComposerOptionControls } from "@/agent-controls/option-controls";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { formatAgentModeLabel, formatThinkingOptionLabel } from "@/agent-controls/labels";
import {
  FAST_MODE_FEATURE_ID,
  isPlanningAgentMode,
  PLAN_MODE_FEATURE_ID,
  resolveNonPlanningModeId,
} from "@/agent-controls/policy";
import type { CommandCenterContribution, CommandCenterIcon } from "./contributions";
import { COMMAND_CENTER_MODELS_SUBLIST_ID, COMMAND_CENTER_PROFILES_SUBLIST_ID } from "./sublist";

const AGENT_SECTION_GROUP = "agent";
const AGENT_SECTION_GROUP_RANK = -0.5;

const GROUP_RANK = {
  thinking: 1.1,
  modes: 1.2,
  planMode: 1.3,
  fastMode: 1.4,
} as const;

export interface AgentControlContributionLabels {
  section: string;
  switchModel: string;
  modelPlaceholder: string;
  applyProfile: string;
  profilePlaceholder: string;
  profile: string;
  model: string;
  thinking: string;
  mode: string;
  planMode: string;
  fast: string;
  on: string;
  off: string;
  profileKeywords: string;
  modelKeywords: string;
  thinkingKeywords: string;
  modeKeywords: string;
  planKeywords: string;
  fastKeywords: string;
}

export function buildAgentControlContributionLabels(
  t: (key: string) => string,
): AgentControlContributionLabels {
  return {
    section: t("shell.commandCenter.agent"),
    switchModel: t("shell.commandCenter.switchModel"),
    modelPlaceholder: t("shell.commandCenter.modelPlaceholder"),
    applyProfile: t("shell.commandCenter.applyProfile"),
    profilePlaceholder: t("shell.commandCenter.profilePlaceholder"),
    profile: t("shell.commandCenter.profileGroupLabel"),
    model: t("shell.commandCenter.modelGroupLabel"),
    thinking: t("shell.commandCenter.thinkingGroupLabel"),
    mode: t("shell.commandCenter.modeGroupLabel"),
    planMode: t("shell.commandCenter.planModeGroupLabel"),
    fast: t("shell.commandCenter.fastModeGroupLabel"),
    on: t("shell.commandCenter.settingOn"),
    off: t("shell.commandCenter.settingOff"),
    profileKeywords: t("shell.commandCenter.profileSearchKeywords"),
    modelKeywords: t("shell.commandCenter.modelSearchKeywords"),
    thinkingKeywords: t("shell.commandCenter.thinkingSearchKeywords"),
    modeKeywords: t("shell.commandCenter.modeSearchKeywords"),
    planKeywords: t("shell.commandCenter.planModeSearchKeywords"),
    fastKeywords: t("shell.commandCenter.fastModeSearchKeywords"),
  };
}

export interface AgentControlContributionIcons {
  model: CommandCenterIcon;
  profiles: CommandCenterIcon;
  profile(profile: AgentControlProfile): CommandCenterIcon;
  provider(provider: AgentProvider): CommandCenterIcon;
  thinking: CommandCenterIcon;
  planMode: CommandCenterIcon;
  mode(modeId: string): CommandCenterIcon;
  control(control: AgentOptionControl): CommandCenterIcon;
}

interface CommandCenterChoice {
  id: string;
  path: readonly string[];
  keywords?: readonly string[];
  icon?: CommandCenterIcon;
  selected: boolean;
  testId?: string;
  select(): void | Promise<void>;
}

interface CommandCenterChoiceGroup {
  id: string;
  rank: number;
  label: string;
  keywords: readonly string[];
  choices: readonly CommandCenterChoice[];
}

/** A profile as the command center offers it: stays runnable when active so users can reset drifted settings. */
export interface AgentControlProfile {
  id: string;
  name: string;
  /** "Claude Code · Opus 5 · Plan · Think hard" */
  summary: string;
  icon: string;
  color: string;
}

export interface AgentControlContributionSource {
  serverId: string;
  ownerKey: string;
  provider: string | null;
  labels: AgentControlContributionLabels;
  icons: AgentControlContributionIcons;
  /** Absent when the host has no profiles to offer this surface. */
  profiles?: {
    rows: readonly AgentControlProfile[];
    activeProfileId?: string | null;
    apply(profileId: string): void;
  };
  models: {
    providers: readonly ProviderSelectorProvider[];
    selectedProvider: string | null;
    selectedModelId: string | null;
    select(provider: AgentProvider, modelId: string): void | Promise<void>;
  };
  thinking: {
    options: readonly AgentSelectOption[];
    selectedId: string | null;
    select(optionId: string): void | Promise<void>;
  };
  modes?: {
    options: readonly AgentMode[];
    selectedId: string | null;
    defaultModeId: string | null;
    select(modeId: string): void | Promise<void>;
  };
  optionControls: ComposerOptionControls;
}

function buildContributions(
  groups: readonly CommandCenterChoiceGroup[],
): CommandCenterContribution[] {
  const contributions: CommandCenterContribution[] = [];
  for (const group of groups) {
    for (const [rank, choice] of group.choices.entries()) {
      contributions.push({
        id: `${group.id}:${choice.id}`,
        group: group.id,
        groupRank: group.rank,
        rank,
        keywords: [...group.keywords, ...(choice.keywords ?? [])],
        visibility: "query",
        run: () => {
          if (!choice.selected) return choice.select();
        },
        presentation: {
          kind: "choice",
          path: [group.label, ...choice.path],
          icon: choice.icon,
          selected: choice.selected,
          testId: choice.testId,
        },
      });
    }
  }
  return contributions;
}

function buildModelSublistContribution(
  source: AgentControlContributionSource,
): CommandCenterContribution | null {
  const items: CommandCenterContribution[] = [];
  let selectedLabel: string | undefined;
  let rank = 0;

  // Put the active provider's models first so the current selection is immediately visible when
  // entering Switch model, while preserving the relative order of every other provider.
  const orderedProviders = [...source.models.providers].sort((left, right) => {
    const leftSelected = left.id === source.models.selectedProvider ? 0 : 1;
    const rightSelected = right.id === source.models.selectedProvider ? 0 : 1;
    return leftSelected - rightSelected;
  });

  for (const provider of orderedProviders) {
    if (provider.modelSelection.kind !== "models") continue;
    const agentProvider = provider.id;
    const icon = source.icons.provider(agentProvider);
    for (const model of provider.modelSelection.rows) {
      if (!model.modelId) continue;
      const modelId = model.modelId;
      const isSelected =
        source.models.selectedProvider === provider.id && source.models.selectedModelId === modelId;
      if (isSelected) selectedLabel = model.modelLabel;
      items.push({
        id: `models:${provider.id}:${modelId}`,
        group: "models",
        groupRank: 0,
        rank,
        keywords: [modelId],
        visibility: "always",
        run: () => {
          if (!isSelected) return source.models.select(agentProvider, modelId);
        },
        presentation: {
          kind: "choice",
          path: [provider.label, model.modelLabel],
          icon,
          selected: isSelected,
          testId: `command-center-model-${source.serverId}:${provider.id}:${modelId}`,
        },
      });
      rank += 1;
    }
  }

  if (items.length === 0) return null;

  const triggerIcon = source.models.selectedProvider
    ? source.icons.provider(source.models.selectedProvider)
    : source.icons.model;

  return {
    id: "switch-model",
    group: AGENT_SECTION_GROUP,
    groupRank: AGENT_SECTION_GROUP_RANK,
    rank: 0,
    keywords: [source.labels.model, source.labels.modelKeywords],
    visibility: "always",
    presentation: {
      kind: "action",
      title: source.labels.switchModel,
      value: selectedLabel,
      sectionTitle: source.labels.section,
      icon: triggerIcon,
      testId: "command-center-switch-model",
    },
    sublist: {
      kind: "items",
      id: COMMAND_CENTER_MODELS_SUBLIST_ID,
      title: source.labels.switchModel,
      placeholder: source.labels.modelPlaceholder,
      items,
    },
  };
}

function buildProfileSublistContribution(
  source: AgentControlContributionSource,
): CommandCenterContribution | null {
  const profiles = source.profiles;
  if (!profiles || profiles.rows.length === 0) return null;

  const activeProfileId = profiles.activeProfileId ?? null;
  const activeProfile = activeProfileId
    ? profiles.rows.find((profile) => profile.id === activeProfileId)
    : undefined;
  const items: CommandCenterContribution[] = profiles.rows.map((profile, rank) => ({
    id: `profiles:${profile.id}`,
    group: "profiles",
    groupRank: 0,
    rank,
    keywords: [profile.summary],
    visibility: "always",
    run: () => profiles.apply(profile.id),
    presentation: {
      kind: "action",
      title: profile.name,
      subtitle: profile.summary,
      selected: activeProfileId !== null && profile.id === activeProfileId,
      icon: source.icons.profile(profile),
      testId: `command-center-profile-${source.serverId}:${source.ownerKey}:${profile.id}`,
    },
  }));

  return {
    id: "apply-profile",
    group: AGENT_SECTION_GROUP,
    groupRank: AGENT_SECTION_GROUP_RANK,
    rank: 1,
    keywords: [source.labels.profile, source.labels.profileKeywords],
    visibility: "always",
    presentation: {
      kind: "action",
      title: source.labels.applyProfile,
      value: activeProfile?.name,
      sectionTitle: source.labels.section,
      icon: source.icons.profiles,
      testId: "command-center-apply-profile",
    },
    sublist: {
      kind: "items",
      id: COMMAND_CENTER_PROFILES_SUBLIST_ID,
      title: source.labels.applyProfile,
      placeholder: source.labels.profilePlaceholder,
      items,
    },
  };
}

function buildThinkingGroup(source: AgentControlContributionSource): CommandCenterChoiceGroup {
  const choices =
    source.thinking.options.length > 1
      ? source.thinking.options.map(
          (option): CommandCenterChoice => ({
            id: option.id,
            path: [formatThinkingOptionLabel(option)],
            icon: source.icons.thinking,
            selected: option.id === source.thinking.selectedId,
            testId: `command-center-thinking-${source.serverId}:${source.ownerKey}:${option.id}`,
            select: () => source.thinking.select(option.id),
          }),
        )
      : [];
  return {
    id: "thinking",
    rank: GROUP_RANK.thinking,
    label: source.labels.thinking,
    keywords: [source.labels.thinkingKeywords],
    choices,
  };
}

function buildModeGroup(source: AgentControlContributionSource): CommandCenterChoiceGroup {
  const modes = source.modes;
  const choices = modes
    ? modes.options
        .filter((mode) => !isPlanningAgentMode(mode))
        .map(
          (mode): CommandCenterChoice => ({
            id: mode.id,
            path: [formatAgentModeLabel(mode)],
            icon: source.icons.mode(mode.id),
            selected: mode.id === modes.selectedId,
            testId: `command-center-mode-${source.serverId}:${source.ownerKey}:${mode.id}`,
            select: () => modes.select(mode.id),
          }),
        )
    : [];
  return {
    id: "modes",
    rank: GROUP_RANK.modes,
    label: source.labels.mode,
    keywords: [source.labels.modeKeywords],
    choices,
  };
}

function toggleChoices(input: {
  source: AgentControlContributionSource;
  key: "plan" | "fast";
  icon: CommandCenterIcon;
  isOn: boolean;
  turnOn(): void | Promise<void>;
  turnOff(): void | Promise<void>;
}): CommandCenterChoice[] {
  const states = [
    { id: "on", label: input.source.labels.on, selected: input.isOn, select: input.turnOn },
    { id: "off", label: input.source.labels.off, selected: !input.isOn, select: input.turnOff },
  ];
  return states.map((state) => ({
    id: state.id,
    path: [state.label],
    icon: input.icon,
    selected: state.selected,
    testId: `command-center-${input.key}-${input.source.serverId}:${input.source.ownerKey}:${state.id}`,
    select: state.select,
  }));
}

function buildPlanModeGroup(source: AgentControlContributionSource): CommandCenterChoiceGroup {
  const { controls, options, onSetOption } = source.optionControls;
  const planControl = controls.find(
    (control) => control.key === PLAN_MODE_FEATURE_ID && control.type === "toggle",
  );
  let choices: CommandCenterChoice[] = [];
  if (planControl?.type === "toggle") {
    choices = toggleChoices({
      source,
      key: "plan",
      icon: source.icons.control(planControl),
      isOn: readToggleOption(planControl, options),
      turnOn: () => onSetOption(PLAN_MODE_FEATURE_ID, true),
      turnOff: () => onSetOption(PLAN_MODE_FEATURE_ID, false),
    });
  } else if (source.modes) {
    const modes = source.modes;
    const planMode = modes.options.find(isPlanningAgentMode);
    const offModeId = resolveNonPlanningModeId(modes.options, modes.defaultModeId);
    if (planMode && offModeId) {
      choices = toggleChoices({
        source,
        key: "plan",
        icon: source.icons.planMode,
        isOn: modes.selectedId === planMode.id,
        turnOn: () => modes.select(planMode.id),
        turnOff: () => modes.select(offModeId),
      });
    }
  }
  return {
    id: "plan-mode",
    rank: GROUP_RANK.planMode,
    label: source.labels.planMode,
    keywords: [source.labels.planKeywords],
    choices,
  };
}

function buildFastModeGroup(source: AgentControlContributionSource): CommandCenterChoiceGroup {
  const { controls, options, onSetOption } = source.optionControls;
  const fastControl = controls.find(
    (control) => control.key === FAST_MODE_FEATURE_ID && control.type === "toggle",
  );
  const choices =
    fastControl?.type === "toggle"
      ? toggleChoices({
          source,
          key: "fast",
          icon: source.icons.control(fastControl),
          isOn: readToggleOption(fastControl, options),
          turnOn: () => onSetOption(FAST_MODE_FEATURE_ID, true),
          turnOff: () => onSetOption(FAST_MODE_FEATURE_ID, false),
        })
      : [];
  return {
    id: "fast-mode",
    rank: GROUP_RANK.fastMode,
    label: source.labels.fast,
    keywords: [source.labels.fastKeywords],
    choices,
  };
}

export function buildAgentControlContributions(
  source: AgentControlContributionSource,
): CommandCenterContribution[] {
  const contributions: CommandCenterContribution[] = [];
  const modelSublist = buildModelSublistContribution(source);
  if (modelSublist) contributions.push(modelSublist);
  const profileSublist = buildProfileSublistContribution(source);
  if (profileSublist) contributions.push(profileSublist);
  if (source.provider) {
    contributions.push(
      ...buildContributions([
        buildThinkingGroup(source),
        buildModeGroup(source),
        buildPlanModeGroup(source),
        buildFastModeGroup(source),
      ]),
    );
  }
  return contributions;
}
