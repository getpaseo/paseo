/**
 * Workspace scripts: the desktop header popover, and the pages the compact header menu carries.
 * Both share one set of actions and one reading of script status.
 */
export { WorkspaceScriptsButton } from "./workspace-scripts-button";
export {
  useWorkspaceScriptsMenuPages,
  type UseWorkspaceScriptsMenuPagesInput,
  type WorkspaceScriptsMenuPages,
} from "./workspace-scripts-menu-pages";

export { useWorkspaceScriptActions } from "./use-workspace-script-actions";
export { hasUnhealthyScripts } from "./script-status";
