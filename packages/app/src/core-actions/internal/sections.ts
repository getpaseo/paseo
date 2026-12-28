import { visibleBindingsFor, type DisplayPlatform, type EffectiveKeybinding } from "@/keyboard";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { chordStringToShortcutKeys } from "@/keyboard/shortcut-string";

interface ShortcutRowDefinition {
  actionId: string;
  labelKey: string;
  noteKey?: string;
}

interface ShortcutSectionDefinition {
  id: string;
  titleKey: string;
  rows: readonly ShortcutRowDefinition[];
}

/**
 * Settings → Shortcuts and the shortcuts dialog, in display order: sections
 * most-reached-for first, and in each section the shortcut someone opens the
 * sheet to find at the top.
 */
const SHORTCUT_SECTIONS: readonly ShortcutSectionDefinition[] = [
  {
    id: "general",
    titleKey: "settings.shortcuts.sections.general",
    rows: [
      {
        actionId: "paseo.command-center.toggle",
        labelKey: "settings.shortcuts.help.toggleCommandCenter",
      },
      { actionId: "paseo.command-center.files", labelKey: "settings.shortcuts.help.searchFiles" },
      {
        actionId: "paseo.command-center.archived",
        labelKey: "settings.shortcuts.help.showArchived",
      },
      {
        actionId: "paseo.shortcuts-dialog.toggle",
        labelKey: "settings.shortcuts.help.showKeyboardShortcuts",
        noteKey: "settings.shortcuts.helpNotes.showKeyboardShortcuts",
      },
      { actionId: "paseo.settings.toggle", labelKey: "settings.shortcuts.help.toggleSettings" },
      { actionId: "paseo.theme.cycle", labelKey: "settings.shortcuts.help.cycleTheme" },
    ],
  },
  {
    id: "workspaces",
    titleKey: "settings.shortcuts.sections.workspaces",
    rows: [
      { actionId: "paseo.project.open", labelKey: "settings.shortcuts.help.openProject" },
      { actionId: "paseo.workspace.new", labelKey: "settings.shortcuts.help.newWorkspace" },
      {
        actionId: "paseo.workspace.switcher.next",
        labelKey: "settings.shortcuts.help.switchRecentWorkspace",
      },
      {
        actionId: "paseo.workspace.switcher.previous",
        labelKey: "settings.shortcuts.help.switchRecentWorkspaceReverse",
      },
      {
        actionId: "paseo.workspace.navigate.index",
        labelKey: "settings.shortcuts.help.jumpToWorkspace",
      },
      {
        actionId: "paseo.workspace.previous",
        labelKey: "settings.shortcuts.help.previousWorkspace",
      },
      { actionId: "paseo.workspace.next", labelKey: "settings.shortcuts.help.nextWorkspace" },
      { actionId: "paseo.workspace.pin", labelKey: "Pin chat" },
      { actionId: "paseo.workspace.archive", labelKey: "settings.shortcuts.help.archiveWorkspace" },
      { actionId: "paseo.workspace.archive.undo", labelKey: "Undo archive workspace" },
    ],
  },
  {
    id: "git",
    titleKey: "settings.shortcuts.sections.git",
    rows: [
      { actionId: "paseo.git.fetch", labelKey: "workspace.git.actions.fetch.label" },
      { actionId: "paseo.git.pull", labelKey: "workspace.git.actions.pull.label" },
      { actionId: "paseo.git.pull.rebase", labelKey: "workspace.git.actions.pullRebase.label" },
      { actionId: "paseo.git.push", labelKey: "workspace.git.actions.push.label" },
      { actionId: "paseo.git.push.force", labelKey: "workspace.git.actions.forcePush.label" },
      { actionId: "paseo.git.sync", labelKey: "workspace.git.actions.sync.label" },
      { actionId: "paseo.git.commit", labelKey: "workspace.git.actions.commit.label" },
      { actionId: "paseo.git.commit.push", labelKey: "workspace.git.actions.commitAndPush.label" },
      {
        actionId: "paseo.git.commit.pr",
        labelKey: "workspace.git.actions.commitPushAndCreatePr.label",
      },
      { actionId: "paseo.git.pr.create", labelKey: "workspace.git.actions.createPr.label" },
      { actionId: "paseo.git.pr.view", labelKey: "workspace.git.actions.viewPr" },
      { actionId: "paseo.git.pr.merge", labelKey: "workspace.git.actions.mergePr.label" },
      { actionId: "paseo.git.branch.merge", labelKey: "workspace.git.actions.mergeBranch.label" },
      {
        actionId: "paseo.git.branch.update",
        labelKey: "workspace.git.actions.mergeFromBase.commandLabel",
      },
    ],
  },
  {
    id: "tabs-panes",
    titleKey: "settings.shortcuts.sections.tabsPanes",
    rows: [
      { actionId: "paseo.workspace.tab.menu.open", labelKey: "settings.shortcuts.help.newTab" },
      { actionId: "paseo.workspace.tab.target.agent", labelKey: "workspace.tabs.actions.newAgent" },
      { actionId: "paseo.workspace.terminal.new", labelKey: "settings.shortcuts.help.newTerminal" },
      {
        actionId: "paseo.workspace.tab.target.browser",
        labelKey: "workspace.tabs.actions.newBrowser",
      },
      {
        actionId: "paseo.workspace.tab.target.changes",
        labelKey: "workspace.tabs.actions.changes",
      },
      { actionId: "paseo.workspace.tab.target.files", labelKey: "workspace.tabs.actions.files" },
      {
        actionId: "paseo.workspace.tab.close-current",
        labelKey: "settings.shortcuts.help.closeCurrentTab",
      },
      {
        actionId: "paseo.workspace.tab.reopen-closed",
        labelKey: "settings.shortcuts.help.reopenClosedTab",
      },
      {
        actionId: "paseo.workspace.tab.navigate.index",
        labelKey: "settings.shortcuts.help.jumpToTab",
      },
      { actionId: "paseo.workspace.tab.previous", labelKey: "settings.shortcuts.help.previousTab" },
      { actionId: "paseo.workspace.tab.next", labelKey: "settings.shortcuts.help.nextTab" },
      {
        actionId: "paseo.workspace.pane.split.right",
        labelKey: "settings.shortcuts.help.splitPaneRight",
      },
      {
        actionId: "paseo.workspace.pane.split.down",
        labelKey: "settings.shortcuts.help.splitPaneDown",
      },
      {
        actionId: "paseo.workspace.pane.focus.left",
        labelKey: "settings.shortcuts.help.focusPaneLeft",
      },
      {
        actionId: "paseo.workspace.pane.focus.right",
        labelKey: "settings.shortcuts.help.focusPaneRight",
      },
      {
        actionId: "paseo.workspace.pane.focus.up",
        labelKey: "settings.shortcuts.help.focusPaneUp",
      },
      {
        actionId: "paseo.workspace.pane.focus.down",
        labelKey: "settings.shortcuts.help.focusPaneDown",
      },
      {
        actionId: "paseo.workspace.pane.move-tab.left",
        labelKey: "settings.shortcuts.help.moveTabLeft",
      },
      {
        actionId: "paseo.workspace.pane.move-tab.right",
        labelKey: "settings.shortcuts.help.moveTabRight",
      },
      {
        actionId: "paseo.workspace.pane.move-tab.up",
        labelKey: "settings.shortcuts.help.moveTabUp",
      },
      {
        actionId: "paseo.workspace.pane.move-tab.down",
        labelKey: "settings.shortcuts.help.moveTabDown",
      },
      {
        actionId: "paseo.workspace.pane.maximize.toggle",
        labelKey: "settings.shortcuts.help.toggleMaximizePane",
      },
      { actionId: "paseo.workspace.pane.close", labelKey: "settings.shortcuts.help.closePane" },
    ],
  },
  {
    id: "layout",
    titleKey: "settings.shortcuts.sections.layout",
    rows: [
      {
        actionId: "paseo.sidebar.toggle.left",
        labelKey: "settings.shortcuts.help.toggleLeftSidebar",
      },
      {
        actionId: "paseo.sidebar.toggle.right",
        labelKey: "settings.shortcuts.help.toggleRightSidebar",
      },
      {
        actionId: "paseo.sidebar.toggle.both",
        labelKey: "settings.shortcuts.help.toggleBothSidebars",
      },
      {
        actionId: "paseo.workspace.focus.toggle",
        labelKey: "settings.shortcuts.help.toggleFocusMode",
      },
    ],
  },
  {
    id: "agent-input",
    titleKey: "settings.shortcuts.sections.agentInput",
    rows: [
      {
        actionId: "paseo.message-input.focus",
        labelKey: "settings.shortcuts.help.focusMessageInput",
      },
      {
        actionId: "paseo.message-input.model-toggle",
        labelKey: "settings.shortcuts.help.toggleModelPicker",
      },
      {
        actionId: "paseo.message-input.effort-cycle",
        labelKey: "settings.shortcuts.help.cycleEffort",
      },
      {
        actionId: "paseo.message-input.mode-cycle",
        labelKey: "settings.shortcuts.help.cycleAgentMode",
      },
      {
        actionId: "paseo.message-input.voice-toggle",
        labelKey: "settings.shortcuts.help.toggleVoiceMode",
      },
      {
        actionId: "paseo.message-input.dictation-toggle",
        labelKey: "settings.shortcuts.help.startStopDictation",
      },
      { actionId: "paseo.agent.interrupt", labelKey: "settings.shortcuts.help.interruptAgent" },
      {
        actionId: "paseo.message-input.voice-mute-toggle",
        labelKey: "settings.shortcuts.help.muteUnmuteVoiceMode",
      },
    ],
  },
];

export interface ShortcutRow {
  /**
   * The action id for the action's first binding on this platform; the action
   * id and the binding id for any further one. `#` cannot appear in an action
   * id, so no row's id is another action's.
   */
  id: string;
  label: string;
  note?: string;
  /** The binding a rebind edits. An action with several bindings here has a row for each. */
  binding: EffectiveKeybinding;
  /** The keys that fire it, or `null` when the user unassigned it. */
  chord: ShortcutKey[][] | null;
}

export interface ShortcutSection {
  id: string;
  title: string;
  rows: ShortcutRow[];
}

/** A section listed after core's, such as one per plugin, with its text resolved. */
export interface ShortcutSectionInput {
  id: string;
  title: string;
  rows: readonly { actionId: string; label: string }[];
}

function rowsFor(
  definition: { actionId: string; label: string; note?: string },
  bindings: readonly EffectiveKeybinding[],
  platform: DisplayPlatform,
): ShortcutRow[] {
  return visibleBindingsFor(bindings, definition.actionId, platform).map((binding, index) => {
    const row: ShortcutRow = {
      id: index === 0 ? definition.actionId : `${definition.actionId}#${binding.id}`,
      label: definition.label,
      binding,
      chord: binding.parsedChord.length === 0 ? null : chordStringToShortcutKeys(binding.combo),
    };
    if (definition.note) row.note = definition.note;
    return row;
  });
}

/**
 * The shortcut sections for this platform: core's, then `sections` in order. A
 * row with no binding here is left out, and so is a section left empty.
 */
export function buildShortcutSections(input: {
  bindings: readonly EffectiveKeybinding[];
  platform: DisplayPlatform;
  translate: (key: string) => string;
  sections?: readonly ShortcutSectionInput[];
}): ShortcutSection[] {
  const { bindings, platform, translate } = input;
  const core: ShortcutSectionInput[] = SHORTCUT_SECTIONS.map((section) => ({
    id: section.id,
    title: translate(section.titleKey),
    rows: section.rows.map((row) => ({
      actionId: row.actionId,
      label: translate(row.labelKey),
      ...(row.noteKey ? { note: translate(row.noteKey) } : {}),
    })),
  }));
  return [...core, ...(input.sections ?? [])].flatMap((section) => {
    const rows = section.rows.flatMap((row) => rowsFor(row, bindings, platform));
    return rows.length > 0 ? [{ id: section.id, title: section.title, rows }] : [];
  });
}
