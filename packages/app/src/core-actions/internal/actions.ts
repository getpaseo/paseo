import type { ActionContext } from "@/actions";

interface CoreActionDefinition {
  id: string;
  title: string;
  context?: ActionContext;
}

/**
 * Every action Paseo itself registers. A shortcut, a Command Center row or a
 * button dispatches one of these ids; a mounted surface attaches the handler,
 * and the app shell supplies the `run` for the ones no surface owns.
 */
export const CORE_ACTIONS: readonly CoreActionDefinition[] = [
  // App shell
  { id: "paseo.project.open", title: "Open project" },
  { id: "paseo.workspace.new", title: "New workspace" },
  { id: "paseo.command-center.toggle", title: "Toggle command center" },
  { id: "paseo.command-center.files", title: "Search files" },
  { id: "paseo.command-center.archived", title: "Show archived" },
  { id: "paseo.shortcuts-dialog.toggle", title: "Show keyboard shortcuts" },
  { id: "paseo.settings.toggle", title: "Toggle settings" },
  { id: "paseo.theme.cycle", title: "Cycle theme" },
  { id: "paseo.sidebar.toggle.left", title: "Toggle left sidebar" },
  { id: "paseo.sidebar.toggle.right", title: "Toggle right sidebar", context: "workspace" },
  { id: "paseo.sidebar.toggle.both", title: "Toggle both sidebars" },
  { id: "paseo.workspace.navigate.index", title: "Jump to workspace" },
  { id: "paseo.workspace.previous", title: "Previous workspace" },
  { id: "paseo.workspace.next", title: "Next workspace" },
  { id: "paseo.workspace.switcher.next", title: "Switch to recent workspace" },
  { id: "paseo.workspace.switcher.previous", title: "Switch to recent workspace (reverse)" },
  { id: "paseo.workspace.project.pick", title: "Switch project" },

  // Workspace
  { id: "paseo.workspace.archive", title: "Archive workspace", context: "workspace" },
  { id: "paseo.workspace.archive.undo", title: "Undo archive workspace" },
  { id: "paseo.workspace.pin", title: "Pin chat", context: "workspace" },
  { id: "paseo.workspace.rename", title: "Rename workspace", context: "workspace" },
  { id: "paseo.workspace.setup.show", title: "Show setup", context: "workspace" },
  { id: "paseo.workspace.focus.toggle", title: "Toggle focus mode", context: "workspace" },

  // Git, on the workspace's checkout
  { id: "paseo.git.fetch", title: "Fetch", context: "workspace" },
  { id: "paseo.git.pull", title: "Pull", context: "workspace" },
  { id: "paseo.git.pull.rebase", title: "Pull (Rebase)", context: "workspace" },
  { id: "paseo.git.push", title: "Push", context: "workspace" },
  { id: "paseo.git.push.force", title: "Force Push", context: "workspace" },
  { id: "paseo.git.sync", title: "Sync", context: "workspace" },
  { id: "paseo.git.commit", title: "Commit", context: "workspace" },
  { id: "paseo.git.commit.push", title: "Commit & Push", context: "workspace" },
  { id: "paseo.git.commit.pr", title: "Commit, Push & Create PR", context: "workspace" },
  { id: "paseo.git.pr.create", title: "Create PR", context: "workspace" },
  { id: "paseo.git.pr.view", title: "View PR", context: "workspace" },
  { id: "paseo.git.pr.merge", title: "Merge PR", context: "workspace" },
  { id: "paseo.git.branch.merge", title: "Merge branch", context: "workspace" },
  { id: "paseo.git.branch.update", title: "Update from base branch", context: "workspace" },

  // Tabs
  { id: "paseo.workspace.tab.menu.open", title: "New tab", context: "workspace" },
  { id: "paseo.workspace.tab.target.agent", title: "New agent", context: "workspace" },
  { id: "paseo.workspace.tab.target.browser", title: "New browser", context: "workspace" },
  { id: "paseo.workspace.tab.target.changes", title: "Changes", context: "workspace" },
  { id: "paseo.workspace.tab.target.files", title: "Files", context: "workspace" },
  { id: "paseo.workspace.terminal.new", title: "New terminal", context: "workspace" },
  { id: "paseo.workspace.tab.close-current", title: "Close current tab", context: "workspace" },
  { id: "paseo.workspace.tab.reopen-closed", title: "Reopen closed tab", context: "workspace" },
  { id: "paseo.workspace.tab.navigate.index", title: "Jump to tab", context: "workspace" },
  { id: "paseo.workspace.tab.previous", title: "Previous tab", context: "workspace" },
  { id: "paseo.workspace.tab.next", title: "Next tab", context: "workspace" },
  { id: "paseo.workspace.tab.open.changes", title: "Open changes", context: "workspace" },
  { id: "paseo.workspace.tab.open.files", title: "Open files", context: "workspace" },
  { id: "paseo.workspace.tab.open.pull-request", title: "Open pull request", context: "workspace" },
  {
    id: "paseo.workspace.tab.open.pull-request.side-pane",
    title: "Open pull request in side pane",
    context: "workspace",
  },
  {
    id: "paseo.workspace.tab.open.pull-request.focused-pane",
    title: "Open pull request in focused pane",
    context: "workspace",
  },
  { id: "paseo.workspace.tab.rename-current", title: "Rename tab", context: "workspace" },
  { id: "paseo.workspace.tab.reload-current", title: "Reload agent", context: "workspace" },
  {
    id: "paseo.workspace.tab.copy-resume-command",
    title: "Copy resume command",
    context: "workspace",
  },
  { id: "paseo.workspace.tab.copy-id", title: "Copy id", context: "workspace" },
  { id: "paseo.workspace.tab.copy-file-path", title: "Copy file path", context: "workspace" },
  { id: "paseo.workspace.tab.reveal-in-files", title: "Reveal in files", context: "workspace" },
  { id: "paseo.workspace.tab.close-left", title: "Close tabs to the left", context: "workspace" },
  { id: "paseo.workspace.tab.close-right", title: "Close tabs to the right", context: "workspace" },
  { id: "paseo.workspace.tab.close-others", title: "Close other tabs", context: "workspace" },

  // Panes
  { id: "paseo.workspace.pane.split.right", title: "Split pane right", context: "workspace" },
  { id: "paseo.workspace.pane.split.down", title: "Split pane down", context: "workspace" },
  { id: "paseo.workspace.pane.focus.left", title: "Focus pane left", context: "workspace" },
  { id: "paseo.workspace.pane.focus.right", title: "Focus pane right", context: "workspace" },
  { id: "paseo.workspace.pane.focus.up", title: "Focus pane up", context: "workspace" },
  { id: "paseo.workspace.pane.focus.down", title: "Focus pane down", context: "workspace" },
  { id: "paseo.workspace.pane.move-tab.left", title: "Move tab left", context: "workspace" },
  { id: "paseo.workspace.pane.move-tab.right", title: "Move tab right", context: "workspace" },
  { id: "paseo.workspace.pane.move-tab.up", title: "Move tab up", context: "workspace" },
  { id: "paseo.workspace.pane.move-tab.down", title: "Move tab down", context: "workspace" },
  {
    id: "paseo.workspace.pane.maximize.toggle",
    title: "Toggle maximize pane",
    context: "workspace",
  },
  { id: "paseo.workspace.pane.close", title: "Close pane", context: "workspace" },

  // Composer
  { id: "paseo.agent.interrupt", title: "Interrupt agent", context: "agent" },
  { id: "paseo.message-input.focus", title: "Focus message input", context: "agent" },
  { id: "paseo.message-input.model-toggle", title: "Toggle model picker", context: "agent" },
  { id: "paseo.message-input.effort-cycle", title: "Cycle effort", context: "agent" },
  { id: "paseo.message-input.mode-cycle", title: "Cycle agent mode", context: "agent" },
  { id: "paseo.message-input.voice-toggle", title: "Toggle voice mode", context: "agent" },
  { id: "paseo.message-input.voice-mute-toggle", title: "Mute voice mode", context: "agent" },
  { id: "paseo.message-input.dictation-toggle", title: "Start/stop dictation", context: "agent" },
  { id: "paseo.message-input.dictation-confirm", title: "Confirm dictation", context: "agent" },
];
