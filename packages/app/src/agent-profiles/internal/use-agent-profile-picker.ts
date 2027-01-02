import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { mergeCreateAgentSelectionPreferences } from "@/create-agent-preferences/preferences";
import { applyLiveAgentConfig } from "@/composer/agent-mutations";
import { useFormPreferences } from "@/hooks/use-form-preferences";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { showProviderNoticeToast } from "@/utils/provider-notice-toast";
import {
  materializeAgentProfile,
  reconcileMaterializedProfileMode,
  toAgentConfigApply,
  type MaterializedAgentProfile,
} from "./materialize-profile";
import { selectApplicableProfiles } from "./applicable-profiles";
import { buildAgentProfileTags } from "./profile-summary";
import { willAdoptStagedAgentProfile } from "./resolve-active-agent-profile";
import { useAgentProfiles } from "./use-agent-profiles";

/** The draft composer owns profile application as one state transition. */
export interface DraftAgentProfileControls {
  applyProfile: (profile: MaterializedAgentProfile) => void;
}

export type AgentProfileApplyTarget =
  | {
      kind: "agent";
      agentId: string;
      availableModeIds: readonly string[] | null;
      currentProvider?: string | null;
      isSwitchInFlight?: () => boolean;
      onApplySameProvider?: () => void;
      onStageProviderSwitch?: (
        profile: MaterializedAgentProfile,
        options: { adoptProfile: boolean },
      ) => void;
    }
  | { kind: "draft"; controls: DraftAgentProfileControls };

/** Everything the model picker renders for one profile. It never sees the profile itself. */
export interface AgentProfilePickerRow {
  id: string;
  provider: string;
  /** Empty when the profile names no model. */
  modelId: string;
  /** Icon registry key and identity colour; either may be empty for the default glyph. */
  icon: string;
  color: string;
  name: string;
  /** "Claude Code · Opus 5 · Plan · Think hard" */
  summary: string;
}

export interface AgentProfilePicker {
  rows: AgentProfilePickerRow[];
  activeProfileId: string | null;
  applyProfile: (profileId: string) => void;
  /** What a picked profile configures: a running agent, or the draft of a new one. */
  target: AgentProfileApplyTarget["kind"];
}

export interface UseAgentProfilePickerInput {
  serverId: string | null;
  /**
   * Providers this composer can actually run; pass a stable reference. A profile
   * naming anything else is hidden rather than shown as a row that cannot do
   * what it says — a live agent is one provider's process and cannot switch, and
   * the draft form ignores a provider the host does not offer.
   */
  availableProviders: readonly string[];
  activeProfileId?: string | null;
  target: AgentProfileApplyTarget;
}

/**
 * The agent-profiles section of the model picker: the rows to draw, and what
 * pressing one does. A supported host returns an empty row list when there is
 * nothing applicable so the picker can retain its settings shortcut without
 * pinning an empty section. Unsupported or still-loading hosts return `null`.
 */
export function useAgentProfilePicker(
  input: UseAgentProfilePickerInput,
): AgentProfilePicker | null {
  const { serverId, availableProviders, activeProfileId = null, target } = input;
  const { t } = useTranslation();
  const { profiles, isSupported } = useAgentProfiles(serverId);
  // COMPAT(agentProfileAttribution): added in v0.22.3, remove gate after 2027-06-21.
  const attributes = useHostFeature(serverId, "agentProfileAttribution");
  // Profiles are host config, so their labels read from the host-wide catalog
  // rather than a workspace's. That is also the key the settings section uses,
  // so every composer on a host shares one query instead of adding its own.
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const { updatePreferences } = useFormPreferences();
  const client = useSessionStore((state) => state.sessions[serverId ?? ""]?.client ?? null);
  const toast = useToast();

  const applicableProfiles = useMemo(() => {
    if (!isSupported || !profiles) {
      return [];
    }
    return selectApplicableProfiles(profiles, availableProviders);
  }, [availableProviders, isSupported, profiles]);

  const formatFeatureCount = useCallback(
    (count: number) =>
      count === 1
        ? t("settings.host.agentProfiles.featureCountOne", { count })
        : t("settings.host.agentProfiles.featureCount", { count }),
    [t],
  );

  const systemPromptLabel = t("settings.host.agentProfiles.systemPromptLabel");

  const rows = useMemo<AgentProfilePickerRow[]>(
    () =>
      applicableProfiles.map((profile) => ({
        id: profile.id,
        provider: profile.provider,
        modelId: profile.model?.trim() ?? "",
        icon: profile.icon ?? "",
        color: profile.color ?? "",
        name: profile.name,
        summary: buildAgentProfileTags({
          profile,
          entries,
          formatFeatureCount,
          systemPromptLabel,
        })
          .map((tag) => tag.label)
          .join(" · "),
      })),
    [applicableProfiles, entries, formatFeatureCount, systemPromptLabel],
  );

  const persistSelection = useCallback(
    (resolved: MaterializedAgentProfile) => {
      void updatePreferences((current) =>
        mergeCreateAgentSelectionPreferences({
          preferences: current,
          provider: resolved.provider,
          modelId: resolved.modelId,
          modeId: resolved.modeId,
          thinkingOptionId: resolved.thinkingOptionId,
          ...(Object.keys(resolved.options).length > 0 ? { options: resolved.options } : {}),
        }),
      ).catch((error) => {
        console.warn("[useAgentProfilePicker] persist profile selection failed", error);
      });
    },
    [updatePreferences],
  );

  const applyProfile = useCallback(
    (profileId: string) => {
      const profile = applicableProfiles.find((entry) => entry.id === profileId);
      if (!profile) {
        return;
      }
      // Without attribution the daemon drops the id, so keep it out of the draft and staged state.
      const resolved = attributes
        ? materializeAgentProfile(profile)
        : { ...materializeAgentProfile(profile), profileId: "" };

      if (target.kind === "draft") {
        target.controls.applyProfile(resolved);
        return;
      }

      if (
        target.onStageProviderSwitch &&
        (target.isSwitchInFlight?.() ||
          (target.currentProvider && resolved.provider !== target.currentProvider))
      ) {
        const currentStoredProfile = serverId
          ? useSessionStore.getState().sessions[serverId]?.agents.get(target.agentId)?.profile
          : undefined;
        const adoptProfile = willAdoptStagedAgentProfile({
          targetProfile: profile,
          currentStoredProfile,
          liveProfiles: profiles,
        });
        target.onStageProviderSwitch(resolved, { adoptProfile });
        if (!adoptProfile && (currentStoredProfile || resolved.systemPrompt.length > 0)) {
          toast.show(
            t("modelSelector.profileSettingsAppliedWithoutPrompt", { name: profile.name }),
            { variant: "info" },
          );
        }
        return;
      }

      target.onApplySameProvider?.();
      const reconciled = reconcileMaterializedProfileMode(resolved, target.availableModeIds);
      if (!reconciled) {
        return;
      }
      persistSelection(reconciled);
      if (!client || !serverId) {
        return;
      }
      void applyLiveAgentConfig({
        serverId,
        agentId: target.agentId,
        config: toAgentConfigApply(reconciled),
        expectedProvider: target.currentProvider ?? undefined,
      })
        .then((notice) => {
          showProviderNoticeToast(toast, notice);
          const updatedAgent = useSessionStore
            .getState()
            .sessions[serverId]?.agents.get(target.agentId);
          const adopted = updatedAgent?.profile?.id === profile.id;
          if (!adopted && (updatedAgent?.profile || resolved.systemPrompt.length > 0)) {
            toast.show(
              t("modelSelector.profileSettingsAppliedWithoutPrompt", { name: profile.name }),
              { variant: "info" },
            );
          }
          return undefined;
        })
        .catch((error) => {
          console.warn("[useAgentProfilePicker] applyAgentConfig failed", error);
          toast.error(toErrorMessage(error));
        });
    },
    [
      applicableProfiles,
      attributes,
      client,
      persistSelection,
      profiles,
      serverId,
      t,
      target,
      toast,
    ],
  );

  return useMemo(
    () =>
      isSupported && profiles !== null
        ? { rows, activeProfileId, applyProfile, target: target.kind }
        : null,
    [activeProfileId, applyProfile, isSupported, profiles, rows, target.kind],
  );
}
