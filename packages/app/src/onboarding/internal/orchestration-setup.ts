import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import {
  areSkillsInstalled,
  hasSelectedSkills,
  useAgentSkills,
  type AgentSkillsController,
} from "@/agent-skills";
import { useToast } from "@/contexts/toast-context";
import { useCliInstall } from "@/desktop/hooks/use-install-status";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import {
  createOnboardingAgentToolsPatch,
  isHostAgentToolsEnabled,
} from "@/screens/settings/agent-tools-config";

export type OrchestrationChoice = "tools" | "defaultSystemPrompt" | "skills" | "cli";
type Choices = Record<OrchestrationChoice, boolean>;

const ALL_ON: Choices = { tools: true, defaultSystemPrompt: true, skills: true, cli: true };

export interface OrchestrationSetupController {
  choices: Choices;
  setChoice: (choice: OrchestrationChoice, on: boolean) => void;
  /**
   * Only the choices this host and app can act on: the default system prompt and skills need host
   * support, the CLI the desktop app.
   */
  offered: Choices;
  /** The skills row's picker and Update act on the host directly, through this. */
  skills: AgentSkillsController;
  isApplying: boolean;
  /**
   * Brings the host in line with the choices; resolves true only when every one took. Each failure
   * is shown to the user.
   */
  apply: () => Promise<boolean>;
}

/**
 * The Orchestration step's choices. Everything starts on and nothing touches the host or this
 * computer until Continue applies them, the way checked projects are added.
 */
export function useOrchestrationSetup(serverId: string): OrchestrationSetupController {
  const { t } = useTranslation();
  const toast = useToast();
  const skills = useAgentSkills(serverId);
  const cli = useCliInstall();
  const supportsToolsConfig = useHostFeature(serverId, "daemonToolsConfig");
  // COMPAT(defaultSystemPrompt): added in v0.23.0, remove gate after 2027-06-28.
  const supportsDefaultSystemPrompt = useHostFeature(serverId, "defaultSystemPrompt");
  const { config, patchConfig } = useDaemonConfig(serverId);
  const [chosen, setChosen] = useState<Choices>(ALL_ON);
  // With nothing picked there is nothing to install, so skills read as off, as they do in Settings.
  const skillsSelected = skills.status === null || hasSelectedSkills(skills.status);
  const choices = useMemo<Choices>(
    () => ({ ...chosen, skills: chosen.skills && skillsSelected }),
    [chosen, skillsSelected],
  );
  const [isApplying, setIsApplying] = useState(false);
  const offered: Choices = {
    tools: true,
    defaultSystemPrompt: supportsDefaultSystemPrompt,
    skills: skills.connected && skills.supported,
    cli: cli.available,
  };

  const setChoice = useCallback((choice: OrchestrationChoice, on: boolean) => {
    setChosen((current) => ({ ...current, [choice]: on }));
  }, []);

  // What the host and this computer have now, or null while it is still being read. A choice is
  // skipped only when it is known to match; an unknown state is always written.
  const toolsEnabled = config ? isHostAgentToolsEnabled(config) : null;
  const defaultSystemPromptEnabled = config ? config.defaultSystemPrompt === true : null;
  const skillsInstalled = skills.status ? areSkillsInstalled(skills.status) : null;
  const cliInstalled = cli.status ? cli.status.installed : null;
  const { reconcile, uninstall } = skills;
  const { setInstalled: setCliInstalled } = cli;
  const offersDefaultSystemPrompt = offered.defaultSystemPrompt;
  const offersSkills = offered.skills;
  const offersCli = offered.cli;

  // The host's own settings go in one patch, so they are saved or refused together.
  const applyHostConfig = useCallback(() => {
    const patch: MutableDaemonConfigPatch = {
      ...createOnboardingAgentToolsPatch({
        enabled: choices.tools,
        currentEnabled: toolsEnabled,
        supportsToolsConfig,
      }),
    };
    if (offersDefaultSystemPrompt && choices.defaultSystemPrompt !== defaultSystemPromptEnabled) {
      patch.defaultSystemPrompt = choices.defaultSystemPrompt;
    }
    if (Object.keys(patch).length === 0) return Promise.resolve(true);
    return patchConfig(patch)
      .then(Boolean, () => false)
      .then((done) => {
        if (!done) toast.error(t("settings.host.orchestration.enableTools.updateFailed"));
        return done;
      });
  }, [
    choices.tools,
    choices.defaultSystemPrompt,
    toolsEnabled,
    defaultSystemPromptEnabled,
    offersDefaultSystemPrompt,
    patchConfig,
    supportsToolsConfig,
    t,
    toast,
  ]);

  const setSkillsInstalled = useCallback(
    (on: boolean) => (on ? reconcile() : uninstall()),
    [reconcile, uninstall],
  );

  const apply = useCallback(async () => {
    setIsApplying(true);
    try {
      const results = await Promise.all([
        applyHostConfig(),
        !offersSkills || choices.skills === skillsInstalled
          ? true
          : setSkillsInstalled(choices.skills),
        !offersCli || choices.cli === cliInstalled ? true : setCliInstalled(choices.cli),
      ]);
      return results.every(Boolean);
    } finally {
      setIsApplying(false);
    }
  }, [
    applyHostConfig,
    choices.cli,
    choices.skills,
    skillsInstalled,
    setSkillsInstalled,
    offersSkills,
    offersCli,
    cliInstalled,
    setCliInstalled,
  ]);

  return {
    choices,
    setChoice,
    offered,
    skills,
    isApplying,
    apply,
  };
}
