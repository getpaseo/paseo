import type { CommandCenterContribution, CommandCenterSublist } from "./contributions";

export const COMMAND_CENTER_FILES_SUBLIST_ID = "files";
export const COMMAND_CENTER_MODELS_SUBLIST_ID = "models";
export const COMMAND_CENTER_PROFILES_SUBLIST_ID = "profiles";
export const COMMAND_CENTER_THEMES_SUBLIST_ID = "themes";
export const COMMAND_CENTER_ARCHIVED_SUBLIST_ID = "archived-workspaces";
export const COMMAND_CENTER_ARCHIVED_AGENTS_SUBLIST_ID = "archived-agents";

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
  /** Sub-lists Command Center owns itself: opened from elsewhere, with no row at root. */
  builtIn?: readonly CommandCenterSublist[];
}

/**
 * Resolve the currently open sub-list against live contributions. Returns null when no sub-list is
 * open or when the sub-list's contributor is unavailable (for example, the agent closed or no
 * workspace directory is active), pruning cleanly back to root.
 */
export function resolveCommandCenterSublist(
  input: ResolveCommandCenterSublistInput,
): CommandCenterSublist | null {
  const { activeSublist } = input;
  if (!activeSublist) return null;
  const owned = input.builtIn?.find((sublist) => sublist.id === activeSublist.id);
  if (owned) return owned;
  for (const contribution of input.contributions) {
    if (contribution.sublist?.id === activeSublist.id) {
      return contribution.sublist;
    }
  }
  return null;
}
