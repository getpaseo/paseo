import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";

export const COMMAND_CENTER_FILES_SUBLIST_ID = "files";
export const COMMAND_CENTER_MODELS_SUBLIST_ID = "models";
export const COMMAND_CENTER_PROFILES_SUBLIST_ID = "profiles";

export interface CommandCenterActiveSublist {
  id: string;
  /**
   * True when Command Center opened directly into this sub-list (for example via Cmd+P), so
   * Escape closes the panel rather than returning to root. Backspace on an empty query and the
   * Back control still return to root either way.
   */
  openedDirectly: boolean;
}

export interface ResolveCommandCenterSublistInput {
  activeSublist: CommandCenterActiveSublist | null;
  contributions: readonly CommandCenterContribution[];
  hasWorkspace: boolean;
  filesFallback: {
    title: string;
    placeholder: string;
  };
}

/**
 * Resolve the currently open sub-list against live contributions. Returns null when no sub-list is
 * open or when the sub-list's source disappeared (for example, the agent or workspace closed),
 * pruning cleanly back to root.
 */
export function resolveCommandCenterSublist(
  input: ResolveCommandCenterSublistInput,
): CommandCenterSublist | null {
  const { activeSublist } = input;
  if (!activeSublist) return null;
  for (const contribution of input.contributions) {
    if (contribution.sublist?.id === activeSublist.id) {
      if (contribution.sublist.kind === "workspace-files" && !input.hasWorkspace) {
        return null;
      }
      return contribution.sublist;
    }
  }
  if (activeSublist.id === COMMAND_CENTER_FILES_SUBLIST_ID && input.hasWorkspace) {
    return {
      kind: "workspace-files",
      id: COMMAND_CENTER_FILES_SUBLIST_ID,
      title: input.filesFallback.title,
      placeholder: input.filesFallback.placeholder,
    };
  }
  return null;
}
