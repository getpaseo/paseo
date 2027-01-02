import type { EvaluatedPlugin } from "./types";

/** What a plugin contributes before it registers anything. */
export function emptyPluginContributions(): Omit<EvaluatedPlugin, "id" | "cleanup"> {
  return {
    surfaces: [],
    settingsScreens: [],
    sidebarViews: [],
    sidebarItems: { header: [], footer: [] },
    legacySidebarItems: [],
    workspaceRowBadgeItems: [],
    filePanels: [],
    composerItems: [],
    composerPillItems: [],
    newWorkspaceItems: [],
    workspacePanels: [],
    actions: [],
    keybindings: [],
    commandCenterItems: [],
    clientSlashCommands: [],
    assistantSelectionActions: [],
    attachmentSources: [],
    themes: [],
    chatFooterItems: [],
    codeBlockRenderers: [],
    markdownMatchers: [],
    timelineTransformers: [],
    timelineRenderers: [],
    notificationOpenHandlers: [],
  };
}
