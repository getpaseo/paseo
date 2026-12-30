import { useCallback } from "react";
import { AgentSkillsRow } from "@/agent-skills";
import { SettingsCard } from "@/components/settings";
import { CommandLineRow } from "@/desktop/components/integrations-section";
import { EnableToolsSwitchRow } from "@/screens/settings/agent-tools-row";
import { DefaultSystemPromptSwitchRow } from "@/screens/settings/default-system-prompt-row";
import type { OrchestrationSetupController } from "../orchestration-setup";

/** One switch per offered integration, all on to start; Continue applies them. */
export function OrchestrationStep({ setup }: { setup: OrchestrationSetupController }) {
  const { choices, setChoice, offered, isApplying } = setup;
  const setTools = useCallback((on: boolean) => setChoice("tools", on), [setChoice]);
  const setDefaultSystemPrompt = useCallback(
    (on: boolean) => setChoice("defaultSystemPrompt", on),
    [setChoice],
  );
  const setSkills = useCallback((on: boolean) => setChoice("skills", on), [setChoice]);
  const setCli = useCallback((on: boolean) => setChoice("cli", on), [setChoice]);
  return (
    <SettingsCard>
      <EnableToolsSwitchRow value={choices.tools} onValueChange={setTools} disabled={isApplying} />
      {offered.defaultSystemPrompt ? (
        <DefaultSystemPromptSwitchRow
          value={choices.defaultSystemPrompt}
          onValueChange={setDefaultSystemPrompt}
          disabled={isApplying}
        />
      ) : null}
      {offered.skills ? (
        <AgentSkillsRow
          skills={setup.skills}
          value={choices.skills}
          onValueChange={setSkills}
          disabled={isApplying}
        />
      ) : null}
      {offered.cli ? (
        <CommandLineRow value={choices.cli} onValueChange={setCli} disabled={isApplying} />
      ) : null}
    </SettingsCard>
  );
}
