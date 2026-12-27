import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  formatResolvedCommand,
  profileTakesPrompt,
  substitutePrompt,
} from "@getpaseo/protocol/terminal-profiles";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import type { AgentInputDraft } from "@/composer/draft/input-draft";
import type { ComposerTextSource } from "@/composer/text-source";
import type { TextReplacement } from "@/composer/types";
import { formatLaunchTarget, resolveLaunchProfile, type LaunchTarget } from "./target";

export interface TerminalComposerState {
  isTerminalLaunch: boolean;
  /** Null for a blank terminal: no command, just the daemon's default shell. */
  selectedTerminalProfile: TerminalProfile | null;
  /** False when there is nothing to type, which puts the composer in read-only. */
  terminalTakesPrompt: boolean;
  /** The resolved command to show in place of a prompt. Null when there is something to type. */
  terminalCommand: string | null;
  /** Placeholder for the editable cases. Empty when read-only, which shows a command instead. */
  terminalPlaceholder: string;
  /**
   * Only the read-only case needs a word: there is nothing to type, so the
   * button is the whole interaction. When you can type, the icon matches chat.
   */
  terminalSubmitLabel: string | undefined;
  /**
   * Changes whenever the target does, which is what asks the composer to take
   * focus again on web. Picking from the menu moves focus into the menu, and
   * you almost always want to type next, so hand it back.
   */
  launchFocusKey: string;
}

export interface ResolveTerminalComposerStateInput {
  launchTarget: LaunchTarget;
  terminalProfiles: readonly TerminalProfile[];
  commandPlaceholder: string;
  promptPlaceholder: (profileName: string) => string;
  submitLabel: string;
}

export function resolveTerminalComposerState(
  input: ResolveTerminalComposerStateInput,
): TerminalComposerState {
  const { launchTarget, terminalProfiles } = input;
  const selectedTerminalProfile = resolveLaunchProfile(launchTarget, terminalProfiles);
  const isTerminalLaunch = launchTarget.kind === "terminal";

  // A blank terminal has no argv to substitute into, so what you type is a
  // command for the shell rather than a prompt. Editable, always: typing a
  // command at a shell prompt is the whole point of a shell.
  if (!selectedTerminalProfile) {
    return {
      isTerminalLaunch,
      selectedTerminalProfile: null,
      terminalTakesPrompt: true,
      terminalCommand: null,
      terminalPlaceholder: input.commandPlaceholder,
      terminalSubmitLabel: undefined,
      launchFocusKey: formatLaunchTarget(launchTarget),
    };
  }

  const takesPrompt = profileTakesPrompt(selectedTerminalProfile);
  return {
    isTerminalLaunch,
    selectedTerminalProfile,
    terminalTakesPrompt: takesPrompt,
    terminalCommand: takesPrompt
      ? null
      : formatResolvedCommand(substitutePrompt(selectedTerminalProfile, "")),
    terminalPlaceholder: takesPrompt ? input.promptPlaceholder(selectedTerminalProfile.name) : "",
    terminalSubmitLabel: takesPrompt ? undefined : input.submitLabel,
    launchFocusKey: formatLaunchTarget(launchTarget),
  };
}

/** Owns the copy so the screen passes state, not strings. */
export function useTerminalComposerState(input: {
  launchTarget: LaunchTarget;
  terminalProfiles: readonly TerminalProfile[];
}): TerminalComposerState {
  const { t } = useTranslation();
  const { launchTarget, terminalProfiles } = input;
  return useMemo(
    () =>
      resolveTerminalComposerState({
        launchTarget,
        terminalProfiles,
        commandPlaceholder: t("newWorkspace.launch.commandPlaceholder"),
        promptPlaceholder: (name) => t("newWorkspace.launch.promptPlaceholder", { name }),
        submitLabel: t("newWorkspace.launch.submit"),
      }),
    [launchTarget, terminalProfiles, t],
  );
}

/**
 * What the terminal composer shows: the prompt's draft, or the command of a profile that takes no
 * prompt. Each launch target loads the text again, because the same composer shows them all.
 */
export function useTerminalComposerText({
  draft,
  command,
  launchFocusKey,
}: {
  draft: Pick<AgentInputDraft, "textSource" | "textReplacement">;
  command: string | null;
  launchFocusKey: string;
}): { source: ComposerTextSource; replacement: TextReplacement } {
  const { textSource, textReplacement } = draft;
  return useMemo(() => {
    const source =
      command === null ? textSource : { getSnapshot: () => command, subscribe: () => () => {} };
    return {
      source,
      replacement: {
        ...textReplacement,
        key: `${launchFocusKey}:${textReplacement.key}`,
        text: source.getSnapshot(),
      },
    };
  }, [command, launchFocusKey, textReplacement, textSource]);
}
