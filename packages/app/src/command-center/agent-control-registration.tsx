import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import Bot from "lucide-react-native/icons/bot";
import Sparkles from "lucide-react-native/icons/sparkles";
import type { AgentMode, AgentProvider, AgentSelectOption } from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import {
  getAgentFeatureIcon,
  getAgentModeIcon,
  PlanModeIcon,
  ThinkingIcon,
} from "@/agent-controls/icons";
import { AgentProfileGlyph, type AgentProfilePicker } from "@/agent-profiles";
import { useProviderIcons } from "@/components/provider-icons";
import type { ComposerOptionControls } from "@/agent-controls/option-controls";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import {
  buildAgentControlContributions,
  buildAgentControlContributionLabels,
  type AgentControlContributionSource,
  type AgentControlProfile,
} from "./agent-control-contributions";
import type { CommandCenterIcon, CommandCenterIconProps } from "./contributions";
import { getCommandCenterIcon } from "./icon";
import { useCommandCenterActions } from "./provider";

export interface AgentControlCommandCenterSource {
  serverId: string;
  ownerKey: string;
  provider: string | null | undefined;
  providerDefinitions: AgentProviderDefinition[];
  /** The same profiles the model picker offers this composer; `null` when the host has none. */
  profiles: AgentProfilePicker | null;
  models: {
    providers: readonly ProviderSelectorProvider[];
    selectedProvider: string | null | undefined;
    selectedModelId: string | null | undefined;
    select(provider: AgentProvider, modelId: string): void | Promise<void>;
  };
  thinking: {
    options: readonly AgentSelectOption[] | null | undefined;
    selectedId: string | null | undefined;
    select(optionId: string): void | Promise<void>;
  };
  modes?: {
    options: readonly AgentMode[];
    selectedId: string | null | undefined;
    select(modeId: string): void | Promise<void>;
  };
  /** Absent when the surface cannot change options (the agent has no client). */
  optionControls: ComposerOptionControls | null;
}

const profileIcons = new Map<string, CommandCenterIcon>();

/** One stable component per icon and colour, so results don't remount on every rebuild. */
function getProfileCommandCenterIcon(profile: AgentControlProfile): CommandCenterIcon {
  const key = `${profile.icon}:${profile.color}`;
  const cached = profileIcons.get(key);
  if (cached) return cached;
  function ProfileCommandCenterIcon({ size }: CommandCenterIconProps) {
    return <AgentProfileGlyph icon={profile.icon} color={profile.color} size={size} />;
  }
  profileIcons.set(key, ProfileCommandCenterIcon);
  return ProfileCommandCenterIcon;
}

function buildProfileContributionSource(
  profiles: AgentProfilePicker | null,
): Pick<AgentControlContributionSource, "profiles"> {
  if (!profiles) return {};
  return {
    profiles: {
      rows: profiles.rows,
      activeProfileId: profiles.activeProfileId,
      apply: profiles.applyProfile,
    },
  };
}

const NO_OPTION_CONTROLS: ComposerOptionControls = {
  controls: [],
  options: {},
  onSetOption: () => undefined,
};

function resolveDefaultModeId(
  provider: string | null | undefined,
  providerDefinitions: AgentProviderDefinition[],
): string | null {
  return (
    providerDefinitions.find((definition) => definition.id === provider)?.defaultModeId ?? null
  );
}

function buildModeContributionSource(
  options: readonly AgentMode[] | undefined,
  selectedId: string | null | undefined,
  select: ((modeId: string) => void | Promise<void>) | undefined,
  defaultModeId: string | null,
): Pick<AgentControlContributionSource, "modes"> {
  if (!options || !select) return {};
  return {
    modes: {
      options,
      selectedId: selectedId ?? null,
      defaultModeId,
      select,
    },
  };
}

export function useAgentControlCommandCenterActions(input: {
  sourceId: string;
  enabled: boolean;
  controls: AgentControlCommandCenterSource;
}): void {
  const { t } = useTranslation();
  const { controls } = input;
  const { optionControls, models, modes, profiles, thinking } = controls;
  const getProviderIcon = useProviderIcons(controls.serverId);
  const actions = useMemo(
    () =>
      buildAgentControlContributions({
        serverId: controls.serverId,
        ownerKey: controls.ownerKey,
        provider: controls.provider ?? null,
        labels: buildAgentControlContributionLabels(t),
        icons: {
          model: getCommandCenterIcon(Bot),
          profiles: getCommandCenterIcon(Sparkles),
          profile: getProfileCommandCenterIcon,
          provider: (provider) => getCommandCenterIcon(getProviderIcon(provider)),
          thinking: getCommandCenterIcon(ThinkingIcon),
          planMode: getCommandCenterIcon(PlanModeIcon),
          mode: (modeId) =>
            getCommandCenterIcon(
              getAgentModeIcon(controls.provider ?? "", modeId, controls.providerDefinitions),
            ),
          control: (control) => getCommandCenterIcon(getAgentFeatureIcon(control.icon)),
        },
        models: {
          providers: models.providers,
          selectedProvider: models.selectedProvider ?? null,
          selectedModelId: models.selectedModelId ?? null,
          select: models.select,
        },
        ...buildProfileContributionSource(profiles),
        thinking: {
          options: thinking.options ?? [],
          selectedId: thinking.selectedId ?? null,
          select: thinking.select,
        },
        ...buildModeContributionSource(
          modes?.options,
          modes?.selectedId,
          modes?.select,
          resolveDefaultModeId(controls.provider, controls.providerDefinitions),
        ),
        optionControls: optionControls ?? NO_OPTION_CONTROLS,
      }),
    [
      getProviderIcon,
      controls.ownerKey,
      controls.provider,
      controls.providerDefinitions,
      controls.serverId,
      optionControls,
      models.providers,
      models.select,
      models.selectedModelId,
      models.selectedProvider,
      modes?.options,
      modes?.select,
      modes?.selectedId,
      profiles,
      thinking.options,
      thinking.select,
      thinking.selectedId,
      t,
    ],
  );

  useCommandCenterActions({
    sourceId: input.sourceId,
    enabled: input.enabled,
    actions,
  });
}
