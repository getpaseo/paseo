import { GIT_COMMANDS } from "@/git/commands";
import type { KeybindingInput } from "@/keyboard";

/**
 * Paseo's default shortcuts, in resolution order: among bindings that match
 * the same key in the same context, the earlier one wins. Binding ids key the
 * user's stored overrides, so an id never changes once shipped.
 */
export const CORE_BINDINGS: readonly KeybindingInput[] = [
  // --- Open project ---
  // Open project moved from Cmd+Shift+O to Cmd+O. The binding ids intentionally
  // keep their original "cmd-shift-o" / "ctrl-shift-o" names: user shortcut
  // overrides are keyed by binding id, so renaming them would silently drop a
  // user's customized Open project shortcut on upgrade.
  {
    id: "agent-new-cmd-shift-o-mac",
    actionId: "paseo.project.open",
    combo: "Cmd+O",
    when: { mac: true },
  },
  {
    id: "agent-new-ctrl-shift-o-non-mac",
    actionId: "paseo.project.open",
    combo: "Ctrl+O",
    when: { mac: false, terminal: false },
  },
  // --- New workspace ---
  {
    id: "workspace-new-cmd-n-mac",
    actionId: "paseo.workspace.new",
    combo: "Cmd+N",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-new-ctrl-n-non-mac",
    actionId: "paseo.workspace.new",
    combo: "Ctrl+N",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Search files (switch project on the New Workspace screen) ---
  {
    id: "workspace-project-pick-cmd-p-mac",
    actionId: "paseo.command-center.files",
    combo: "Cmd+P",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-project-pick-ctrl-p-non-mac",
    actionId: "paseo.command-center.files",
    combo: "Ctrl+P",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Archive workspace ---
  // COMPAT(workspaceArchiveShortcutOverride): added in v0.1.106; remove after
  // 2027-01-11 with a stored-override migration. Keeps existing custom chords.
  {
    id: "worktree-archive-cmd-shift-backspace-mac",
    actionId: "paseo.workspace.archive",
    combo: "Cmd+Shift+Backspace",
    when: { mac: true, commandCenter: false },
  },
  // COMPAT(workspaceArchiveShortcutOverride): added in v0.1.106; remove after
  // 2027-01-11 with a stored-override migration. Keeps existing custom chords.
  {
    id: "worktree-archive-ctrl-shift-backspace-non-mac",
    actionId: "paseo.workspace.archive",
    combo: "Ctrl+Shift+Backspace",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Undo archive workspace ---
  // Only claims the key while an archive can be undone; otherwise text undo runs as usual.
  {
    id: "workspace-archive-undo-cmd-z-mac",
    actionId: "paseo.workspace.archive.undo",
    combo: "Cmd+Z",
    when: { mac: true, commandCenter: false, editable: false, terminal: false },
  },
  {
    id: "workspace-archive-undo-ctrl-z-non-mac",
    actionId: "paseo.workspace.archive.undo",
    combo: "Ctrl+Z",
    when: { mac: false, commandCenter: false, editable: false, terminal: false },
  },
  // --- Pin workspace ---
  {
    id: "workspace-pin-cmd-shift-p-mac",
    actionId: "paseo.workspace.pin",
    combo: "Cmd+Shift+P",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pin-ctrl-shift-p-non-mac",
    actionId: "paseo.workspace.pin",
    combo: "Ctrl+Shift+P",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Tab management ---
  {
    id: "workspace-tab-new-cmd-t-mac",
    actionId: "paseo.workspace.tab.menu.open",
    combo: "Cmd+T",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-tab-new-ctrl-t-non-mac",
    actionId: "paseo.workspace.tab.menu.open",
    combo: "Ctrl+T",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-tab-target-agent-cmd-shift-a-mac",
    actionId: "paseo.workspace.tab.target.agent",
    combo: "Cmd+Shift+A",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-tab-target-agent-ctrl-shift-a-non-mac",
    actionId: "paseo.workspace.tab.target.agent",
    combo: "Ctrl+Shift+A",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-tab-target-browser-cmd-shift-b-mac",
    actionId: "paseo.workspace.tab.target.browser",
    combo: "Cmd+Shift+B",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-tab-target-browser-ctrl-shift-b-non-mac",
    actionId: "paseo.workspace.tab.target.browser",
    combo: "Ctrl+Shift+B",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // Keep the binding id stable so saved overrides from the former Cmd+Shift+C default survive.
  {
    id: "workspace-tab-target-changes-cmd-shift-c-mac",
    actionId: "paseo.workspace.tab.target.changes",
    combo: "Cmd+Shift+G",
    when: { mac: true, commandCenter: false },
  },
  // Keep the binding id stable so saved overrides from the former Ctrl+Shift+C default survive.
  {
    id: "workspace-tab-target-changes-ctrl-shift-c-non-mac",
    actionId: "paseo.workspace.tab.target.changes",
    combo: "Ctrl+Shift+G",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-tab-target-files-cmd-shift-e-mac",
    actionId: "paseo.workspace.tab.target.files",
    combo: "Cmd+Shift+E",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-tab-target-files-ctrl-shift-e-non-mac",
    actionId: "paseo.workspace.tab.target.files",
    combo: "Ctrl+Shift+E",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-tab-close-current-cmd-w-mac",
    actionId: "paseo.workspace.tab.close-current",
    combo: "Cmd+W",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-tab-close-current-ctrl-w-non-mac",
    actionId: "paseo.workspace.tab.close-current",
    combo: "Ctrl+W",
    when: { mac: false, desktop: true, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-tab-close-current-alt-shift-w-web",
    actionId: "paseo.workspace.tab.close-current",
    combo: "Alt+Shift+W",
    when: { desktop: false, commandCenter: false },
  },
  // --- Reopen closed tab ---
  {
    id: "workspace-tab-reopen-closed-cmd-shift-t-mac",
    actionId: "paseo.workspace.tab.reopen-closed",
    combo: "Cmd+Shift+T",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-tab-reopen-closed-ctrl-shift-t-non-mac",
    actionId: "paseo.workspace.tab.reopen-closed",
    combo: "Ctrl+Shift+T",
    when: { mac: false, desktop: true, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-tab-reopen-closed-alt-shift-t-web",
    actionId: "paseo.workspace.tab.reopen-closed",
    combo: "Alt+Shift+T",
    when: { desktop: false, commandCenter: false },
  },
  // --- Workspace index jump ---
  {
    id: "workspace-navigate-index-cmd-digit-mac",
    actionId: "paseo.workspace.navigate.index",
    combo: "Cmd+Digit",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-navigate-index-ctrl-digit-non-mac",
    actionId: "paseo.workspace.navigate.index",
    combo: "Ctrl+Digit",
    when: { mac: false, desktop: true, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-navigate-index-alt-digit-web",
    actionId: "paseo.workspace.navigate.index",
    combo: "Alt+Digit",
    when: { desktop: false, commandCenter: false },
  },
  // --- Tab index jump ---
  {
    id: "workspace-tab-navigate-index-cmd-alt-digit-mac-desktop",
    actionId: "paseo.workspace.tab.navigate.index",
    combo: "Cmd+Alt+Digit",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-index-alt-digit-desktop",
    actionId: "paseo.workspace.tab.navigate.index",
    combo: "Alt+Digit",
    when: { mac: false, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-index-alt-shift-digit-web",
    actionId: "paseo.workspace.tab.navigate.index",
    combo: "Alt+Shift+Digit",
    when: { desktop: false, commandCenter: false },
  },
  // --- Workspace relative navigation ---
  {
    id: "workspace-navigate-relative-cmd-left-mac",
    actionId: "paseo.workspace.previous",
    combo: "Cmd+[",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-navigate-relative-ctrl-left-non-mac",
    actionId: "paseo.workspace.previous",
    combo: "Ctrl+[",
    when: { mac: false, desktop: true, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-navigate-relative-cmd-right-mac",
    actionId: "paseo.workspace.next",
    combo: "Cmd+]",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-navigate-relative-ctrl-right-non-mac",
    actionId: "paseo.workspace.next",
    combo: "Ctrl+]",
    when: { mac: false, desktop: true, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-navigate-relative-alt-left-web",
    actionId: "paseo.workspace.previous",
    combo: "Alt+[",
    when: { desktop: false, commandCenter: false },
  },
  {
    id: "workspace-navigate-relative-alt-right-web",
    actionId: "paseo.workspace.next",
    combo: "Alt+]",
    when: { desktop: false, commandCenter: false },
  },
  // --- Fast MRU workspace switcher ---
  // Physical Ctrl+Tab / Ctrl+Shift+Tab on all desktop OSes (macOS, Windows, Linux), including
  // terminal focus. Web browsers reserve Ctrl+Tab, so web uses Alt+` / Alt+Shift+` in Paseo's
  // existing Alt+* workspace namespace.
  {
    id: "workspace-switcher-next-ctrl-tab-desktop",
    actionId: "paseo.workspace.switcher.next",
    combo: "Ctrl+Tab",
    when: { desktop: true, commandCenter: false },
    holdRelease: true,
  },
  {
    id: "workspace-switcher-prev-ctrl-shift-tab-desktop",
    actionId: "paseo.workspace.switcher.previous",
    combo: "Ctrl+Shift+Tab",
    when: { desktop: true, commandCenter: false },
    holdRelease: true,
  },
  {
    id: "workspace-switcher-next-alt-backquote-web",
    actionId: "paseo.workspace.switcher.next",
    combo: "Alt+`",
    when: { desktop: false, commandCenter: false },
    holdRelease: true,
  },
  {
    id: "workspace-switcher-prev-alt-shift-backquote-web",
    actionId: "paseo.workspace.switcher.previous",
    combo: "Alt+Shift+`",
    when: { desktop: false, commandCenter: false },
    holdRelease: true,
  },
  // --- Tab relative navigation ---
  // macOS desktop uses Cmd+Shift+brackets; the browser owns those keys, so
  // macOS web keeps Alt+Shift alongside every non-mac platform.
  {
    id: "workspace-tab-navigate-relative-cmd-shift-left-mac",
    actionId: "paseo.workspace.tab.previous",
    combo: "Cmd+Shift+[",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-relative-cmd-shift-right-mac",
    actionId: "paseo.workspace.tab.next",
    combo: "Cmd+Shift+]",
    when: { mac: true, desktop: true, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-relative-alt-shift-left",
    actionId: "paseo.workspace.tab.previous",
    combo: "Alt+Shift+[",
    when: { mac: false, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-relative-alt-shift-right",
    actionId: "paseo.workspace.tab.next",
    combo: "Alt+Shift+]",
    when: { mac: false, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-relative-alt-shift-left-mac-web",
    actionId: "paseo.workspace.tab.previous",
    combo: "Alt+Shift+[",
    when: { mac: true, desktop: false, commandCenter: false },
  },
  {
    id: "workspace-tab-navigate-relative-alt-shift-right-mac-web",
    actionId: "paseo.workspace.tab.next",
    combo: "Alt+Shift+]",
    when: { mac: true, desktop: false, commandCenter: false },
  },
  // --- Pane management (mac only, except maximize) ---
  {
    id: "workspace-pane-split-right-cmd-backslash",
    actionId: "paseo.workspace.pane.split.right",
    combo: "Cmd+\\",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pane-split-down-cmd-shift-backslash",
    actionId: "paseo.workspace.pane.split.down",
    combo: "Cmd+Shift+\\",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pane-focus-left-cmd-shift-left",
    actionId: "paseo.workspace.pane.focus.left",
    combo: "Cmd+Shift+ArrowLeft",
    when: { mac: true, commandCenter: false, editable: false },
  },
  {
    id: "workspace-pane-focus-right-cmd-shift-right",
    actionId: "paseo.workspace.pane.focus.right",
    combo: "Cmd+Shift+ArrowRight",
    when: { mac: true, commandCenter: false, editable: false },
  },
  {
    id: "workspace-pane-focus-up-cmd-shift-up",
    actionId: "paseo.workspace.pane.focus.up",
    combo: "Cmd+Shift+ArrowUp",
    when: { mac: true, commandCenter: false, editable: false },
  },
  {
    id: "workspace-pane-focus-down-cmd-shift-down",
    actionId: "paseo.workspace.pane.focus.down",
    combo: "Cmd+Shift+ArrowDown",
    when: { mac: true, commandCenter: false, editable: false },
  },
  {
    id: "workspace-pane-move-tab-left-cmd-shift-alt-left",
    actionId: "paseo.workspace.pane.move-tab.left",
    combo: "Cmd+Alt+Shift+ArrowLeft",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pane-move-tab-right-cmd-shift-alt-right",
    actionId: "paseo.workspace.pane.move-tab.right",
    combo: "Cmd+Alt+Shift+ArrowRight",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pane-move-tab-up-cmd-shift-alt-up",
    actionId: "paseo.workspace.pane.move-tab.up",
    combo: "Cmd+Alt+Shift+ArrowUp",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pane-move-tab-down-cmd-shift-alt-down",
    actionId: "paseo.workspace.pane.move-tab.down",
    combo: "Cmd+Alt+Shift+ArrowDown",
    when: { mac: true, commandCenter: false },
  },
  // Bound on every platform, unlike its pane siblings: Settings only lists a row for a platform that
  // has a binding, so a mac-only default would leave nothing to rebind elsewhere.
  {
    id: "workspace-pane-maximize-toggle-cmd-shift-enter",
    actionId: "paseo.workspace.pane.maximize.toggle",
    combo: "Cmd+Shift+Enter",
    repeat: false,
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-pane-maximize-toggle-ctrl-shift-enter-non-mac",
    actionId: "paseo.workspace.pane.maximize.toggle",
    combo: "Ctrl+Shift+Enter",
    repeat: false,
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "workspace-pane-close-cmd-shift-w",
    actionId: "paseo.workspace.pane.close",
    combo: "Cmd+Shift+W",
    when: { mac: true, commandCenter: false },
  },
  // --- New terminal ---
  // Keep the binding ids stable so saved overrides from the former Cmd/Ctrl+Shift+T defaults survive.
  {
    id: "workspace-terminal-new-cmd-shift-t-mac",
    actionId: "paseo.workspace.terminal.new",
    combo: "Cmd+J",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "workspace-terminal-new-ctrl-shift-t-non-mac",
    actionId: "paseo.workspace.terminal.new",
    combo: "Ctrl+J",
    when: { mac: false, commandCenter: false },
    defaultWhen: { mac: false, commandCenter: false, terminal: false },
  },
  // Silent compat/muscle-memory aliases: never advertised, conflict-free, and
  // suppressed when the platform's primary binding is overridden or unassigned.
  {
    id: "workspace-terminal-new-ctrl-shift-backquote-mac",
    actionId: "paseo.workspace.terminal.new",
    combo: "Ctrl+Shift+`",
    when: { mac: true, commandCenter: false },
    silent: true,
  },
  {
    id: "workspace-terminal-new-ctrl-backquote-mac",
    actionId: "paseo.workspace.terminal.new",
    combo: "Ctrl+`",
    when: { mac: true, commandCenter: false },
    silent: true,
  },
  {
    id: "workspace-terminal-new-ctrl-shift-backquote-non-mac",
    actionId: "paseo.workspace.terminal.new",
    combo: "Ctrl+Shift+`",
    when: { mac: false, commandCenter: false },
    silent: true,
  },
  {
    id: "workspace-terminal-new-ctrl-backquote-non-mac",
    actionId: "paseo.workspace.terminal.new",
    combo: "Ctrl+`",
    when: { mac: false, commandCenter: false },
    silent: true,
  },
  // --- Command center ---
  {
    id: "command-center-toggle-cmd-k-mac",
    actionId: "paseo.command-center.toggle",
    combo: "Cmd+K",
    when: { mac: true },
  },
  {
    id: "command-center-toggle-ctrl-k-non-mac",
    actionId: "paseo.command-center.toggle",
    combo: "Ctrl+K",
    when: { mac: false, terminal: false },
  },
  // --- Show archived: opens Command Center on Archived, or switches the open one to it ---
  {
    id: "command-center-archived-cmd-y-mac",
    actionId: "paseo.command-center.archived",
    combo: "Cmd+Y",
    when: { mac: true },
  },
  {
    id: "command-center-archived-ctrl-y-non-mac",
    actionId: "paseo.command-center.archived",
    combo: "Ctrl+Y",
    when: { mac: false, terminal: false },
  },
  // --- Keyboard shortcuts dialog ---
  {
    id: "shortcuts-dialog-toggle-question-mark",
    actionId: "paseo.shortcuts-dialog.toggle",
    combo: "Shift+?",
    repeat: false,
    when: { focusScope: "other" },
  },
  // --- Sidebar toggles ---
  {
    id: "sidebar-toggle-left-mac-cmd-b",
    actionId: "paseo.sidebar.toggle.left",
    combo: "Cmd+B",
    when: { mac: true },
  },
  {
    id: "sidebar-toggle-left-ctrl-period-non-mac",
    actionId: "paseo.sidebar.toggle.left",
    combo: "Ctrl+B",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "sidebar-toggle-right-cmd-e-mac",
    actionId: "paseo.sidebar.toggle.right",
    combo: "Cmd+E",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "sidebar-toggle-right-ctrl-e-non-mac",
    actionId: "paseo.sidebar.toggle.right",
    combo: "Ctrl+E",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Toggle both sidebars ---
  {
    id: "sidebar-toggle-both-cmd-period-mac",
    actionId: "paseo.sidebar.toggle.both",
    combo: "Cmd+.",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "sidebar-toggle-both-ctrl-period-non-mac",
    actionId: "paseo.sidebar.toggle.both",
    combo: "Ctrl+.",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Settings toggle ---
  {
    id: "settings-toggle-cmd-comma-mac",
    actionId: "paseo.settings.toggle",
    combo: "Cmd+,",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "settings-toggle-ctrl-comma-non-mac",
    actionId: "paseo.settings.toggle",
    combo: "Ctrl+,",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Focus mode ---
  {
    id: "view-toggle-focus-cmd-shift-f-mac",
    actionId: "paseo.workspace.focus.toggle",
    combo: "Cmd+Shift+F",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "view-toggle-focus-ctrl-shift-f-non-mac",
    actionId: "paseo.workspace.focus.toggle",
    combo: "Ctrl+Shift+F",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Theme cycling ---
  {
    id: "theme-cycle-cmd-shift-t-mac",
    actionId: "paseo.theme.cycle",
    combo: "Cmd+Alt+T",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "theme-cycle-ctrl-alt-t-non-mac",
    actionId: "paseo.theme.cycle",
    combo: "Ctrl+Alt+T",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  // --- Message input ---
  {
    id: "message-input-focus-cmd-l-mac",
    actionId: "paseo.message-input.focus",
    combo: "Cmd+L",
    when: { mac: true, commandCenter: false },
  },
  {
    id: "message-input-focus-ctrl-l-non-mac",
    actionId: "paseo.message-input.focus",
    combo: "Ctrl+L",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "message-input-model-toggle-mod-slash",
    actionId: "paseo.message-input.model-toggle",
    combo: "Mod+/",
    repeat: false,
    when: { commandCenter: false, focusScope: ["message-input", "editable", "other"] },
  },
  {
    id: "message-input-effort-cycle-mod-shift-slash",
    actionId: "paseo.message-input.effort-cycle",
    combo: "Mod+Shift+/",
    repeat: false,
    when: { commandCenter: false, focusScope: "message-input" },
  },
  {
    id: "message-input-mode-cycle-shift-tab",
    actionId: "paseo.message-input.mode-cycle",
    combo: "Shift+Tab",
    repeat: false,
    when: { commandCenter: false, focusScope: "message-input" },
  },
  {
    id: "message-input-voice-toggle-cmd-shift-d-mac",
    actionId: "paseo.message-input.voice-toggle",
    combo: "Cmd+Shift+D",
    repeat: false,
    when: { mac: true, commandCenter: false, terminal: false },
  },
  {
    id: "message-input-voice-toggle-ctrl-shift-d-non-mac",
    actionId: "paseo.message-input.voice-toggle",
    combo: "Ctrl+Shift+D",
    repeat: false,
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "message-input-dictation-toggle-cmd-d-mac",
    actionId: "paseo.message-input.dictation-toggle",
    combo: "Cmd+D",
    when: { mac: true, commandCenter: false, terminal: false },
  },
  {
    id: "message-input-dictation-toggle-ctrl-d-non-mac",
    actionId: "paseo.message-input.dictation-toggle",
    combo: "Ctrl+D",
    when: { mac: false, commandCenter: false, terminal: false },
  },
  {
    id: "agent-interrupt",
    actionId: "paseo.agent.interrupt",
    combo: "Escape",
    when: { commandCenter: false, focusScope: ["message-input", "other"] },
    preventDefault: false,
    stopPropagation: false,
  },
  {
    id: "message-input-dictation-confirm-enter",
    actionId: "paseo.message-input.dictation-confirm",
    combo: "Enter",
    when: {
      commandCenter: false,
      focusScope: ["message-input", "other"],
      scope: "paseo.dictation",
    },
  },
  {
    id: "message-input-voice-mute-toggle",
    actionId: "paseo.message-input.voice-mute-toggle",
    combo: "Space",
    repeat: false,
    when: { commandCenter: false, focusScope: "other" },
  },
  // --- Browser pane find + zoom (pane zoom only; the app-window zoom in the
  // desktop View menu keeps its own Cmd/Ctrl+=/-/0 accelerators. While a
  // browser guest has focus, the browser keyboard policy forwards these
  // chords to the pane instead of the menu.) ---
  {
    id: "browser-find-open-cmd-f-mac",
    actionId: "paseo.browser.find.open",
    combo: "Cmd+F",
    when: { mac: true, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-find-open-ctrl-f-non-mac",
    actionId: "paseo.browser.find.open",
    combo: "Ctrl+F",
    when: { mac: false, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-zoom-in-cmd-equal-mac",
    actionId: "paseo.browser.zoom.in",
    combo: "Cmd+=",
    when: { mac: true, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-zoom-in-ctrl-equal-non-mac",
    actionId: "paseo.browser.zoom.in",
    combo: "Ctrl+=",
    when: { mac: false, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-zoom-out-cmd-minus-mac",
    actionId: "paseo.browser.zoom.out",
    combo: "Cmd+-",
    when: { mac: true, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-zoom-out-ctrl-minus-non-mac",
    actionId: "paseo.browser.zoom.out",
    combo: "Ctrl+-",
    when: { mac: false, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-zoom-reset-cmd-0-mac",
    actionId: "paseo.browser.zoom.reset",
    combo: "Cmd+0",
    when: { mac: true, commandCenter: false, focusScope: "browser" },
  },
  {
    id: "browser-zoom-reset-ctrl-0-non-mac",
    actionId: "paseo.browser.zoom.reset",
    combo: "Ctrl+0",
    when: { mac: false, commandCenter: false, focusScope: "browser" },
  },
  // --- Git ---
  // No default keys. Each one is listed so it can be given keys in Settings.
  ...GIT_COMMANDS.map(({ id, bindingId }) => ({
    id: bindingId,
    actionId: id,
    combo: "",
    when: { commandCenter: false },
  })),
];
