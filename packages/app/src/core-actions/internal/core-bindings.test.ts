import { describe, expect, it, vi } from "vitest";
import {
  displayKeysFor,
  isCaptureComplete,
  normalizeCapturedCombo,
  type DisplayPlatform,
  type EffectiveKeybinding,
  type KeyboardShortcutContext,
  type KeyboardShortcutInput,
} from "@/keyboard";
import { keyboardEventToComboString } from "@/keyboard/shortcut-string";
import { UNASSIGNED_COMBO, type ShortcutOverrides } from "@/keyboard/shortcut-override-store";
import { GIT_COMMANDS } from "@/git/commands";
import { formatShortcut } from "@/utils/format-shortcut";
import { createRecordingCoreRegistries } from "../testing";
import { buildShortcutSections, type ShortcutSection } from "./sections";
import {
  getWorkspaceIndexJumpModifierKey,
  getWorkspaceSwitcherCycleKey,
  getWorkspaceSwitcherReleaseModifier,
} from "./workspace-keys";

/**
 * The shipped binding table, driven through the real registries. Every case
 * here pins a default shortcut's keys, conditions, and action.
 */

function keyboardInput(overrides: Partial<KeyboardShortcutInput>): KeyboardShortcutInput {
  return {
    key: "",
    code: "",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    ...overrides,
  };
}

function shortcutContext(
  overrides: Partial<KeyboardShortcutContext> = {},
): KeyboardShortcutContext {
  return {
    isMac: false,
    usesDesktopBindings: false,
    focusScope: "other",
    commandCenterOpen: false,
    ...overrides,
  };
}

function effectiveBindings(overrides: ShortcutOverrides = {}): readonly EffectiveKeybinding[] {
  return createRecordingCoreRegistries(overrides).keybindings.getBindings();
}

/** A keyboard on the core registries; each press reports the action it ran. */
function createKeys(overrides: ShortcutOverrides = {}, scopes: readonly string[] = []) {
  const core = createRecordingCoreRegistries(overrides);
  const activations = scopes.map((name) => core.scopes.activate(name));
  return {
    press(event: Partial<KeyboardShortcutInput>, context: Partial<KeyboardShortcutContext> = {}) {
      const ranBefore = core.ran.length;
      const result = core.keybindings.dispatchKeyDown(
        keyboardInput(event),
        shortcutContext(context),
      );
      const ran = core.ran.slice(ranBefore);
      const first = ran[0];
      return {
        ...result,
        match: first ? { action: first.actionId, index: first.index } : null,
      };
    },
    dispose: () => {
      for (const activation of activations) activation.release();
      core.keybindings.dispose();
    },
  };
}

interface ShortcutResolutionInput {
  event: Partial<KeyboardShortcutInput>;
  context?: Partial<KeyboardShortcutContext>;
  scopes?: readonly string[];
}

function resolveShortcut(input: ShortcutResolutionInput & { overrides?: ShortcutOverrides }) {
  const keys = createKeys(input.overrides, input.scopes);
  const result = keys.press(input.event, input.context);
  keys.dispose();
  return result;
}

function expectShortcutResolution(
  input: ShortcutResolutionInput & {
    action: string;
    index?: number;
    preventDefault?: boolean;
    stopPropagation?: boolean;
  },
) {
  const result = resolveShortcut(input);

  expect(result.match?.action).toBe(input.action);
  if ("index" in input) {
    expect(result.match?.index).toEqual(input.index);
  }
  expect(result.preventDefault).toBe(input.preventDefault ?? true);
  expect(result.stopPropagation).toBe(input.stopPropagation ?? true);
  expect(result.chordPending).toBe(false);
}

function expectNoShortcutResolution(input: ShortcutResolutionInput) {
  const result = resolveShortcut(input);

  expect(result.match).toBeNull();
  expect(result.preventDefault).toBe(false);
  expect(result.chordPending).toBe(false);
}

function translate(key: string): string {
  return `t:${key}`;
}

function sectionsFor(platform: DisplayPlatform, overrides: ShortcutOverrides = {}) {
  return buildShortcutSections({ bindings: effectiveBindings(overrides), platform, translate });
}

function findRow(sections: readonly ShortcutSection[], actionId: string) {
  for (const section of sections) {
    const row = section.rows.find((candidate) => candidate.id === actionId);
    if (row) {
      return row;
    }
  }
  return null;
}

function displayKeys(actionId: string, overrides: ShortcutOverrides, platform: DisplayPlatform) {
  return displayKeysFor(effectiveBindings(overrides), actionId, platform);
}

interface MatchingShortcutCase extends ShortcutResolutionInput {
  name: string;
  action: string;
  index?: number;
  preventDefault?: boolean;
  stopPropagation?: boolean;
}

interface NonMatchingShortcutCase extends ShortcutResolutionInput {
  name: string;
}

interface HelpSectionCase {
  name: string;
  context: DisplayPlatform;
  expectedKeys: Record<string, string[]>;
}

describe("keyboard-shortcuts", () => {
  const matchingCases: MatchingShortcutCase[] = [
    {
      name: "matches Cmd+O to open project",
      event: { key: "o", code: "KeyO", metaKey: true },
      context: { isMac: true },
      action: "paseo.project.open",
    },
    {
      name: "matches Cmd+N to create new workspace on mac",
      event: { key: "n", code: "KeyN", metaKey: true },
      context: { isMac: true, commandCenterOpen: false },
      action: "paseo.workspace.new",
    },
    {
      name: "matches Ctrl+N to create new workspace on non-mac",
      event: { key: "n", code: "KeyN", ctrlKey: true },
      context: { isMac: false, commandCenterOpen: false, focusScope: "other" },
      action: "paseo.workspace.new",
    },
    {
      name: "matches Cmd+P to search workspace files on mac",
      event: { key: "p", code: "KeyP", metaKey: true },
      context: { isMac: true, commandCenterOpen: false },
      action: "paseo.command-center.files",
    },
    {
      name: "matches Ctrl+P to search workspace files on non-mac",
      event: { key: "p", code: "KeyP", ctrlKey: true },
      context: { isMac: false, commandCenterOpen: false, focusScope: "other" },
      action: "paseo.command-center.files",
    },
    {
      name: "matches Cmd+Y to show archived on mac",
      event: { key: "y", code: "KeyY", metaKey: true },
      context: { isMac: true, commandCenterOpen: false },
      action: "paseo.command-center.archived",
    },
    {
      name: "matches Cmd+Y to show archived while the command center is open",
      event: { key: "y", code: "KeyY", metaKey: true },
      context: { isMac: true, commandCenterOpen: true },
      action: "paseo.command-center.archived",
    },
    {
      name: "matches Ctrl+Y to show archived on non-mac",
      event: { key: "y", code: "KeyY", ctrlKey: true },
      context: { isMac: false, commandCenterOpen: true, focusScope: "other" },
      action: "paseo.command-center.archived",
    },
    {
      name: "matches question-mark shortcut to toggle the shortcuts dialog",
      event: { key: "?", code: "Slash", shiftKey: true },
      context: { focusScope: "other" },
      action: "paseo.shortcuts-dialog.toggle",
    },
    {
      name: "matches workspace index jump on web via Alt+digit",
      event: { key: "2", code: "Digit2", altKey: true },
      context: { usesDesktopBindings: false },
      action: "paseo.workspace.navigate.index",

      index: 2,
    },
    {
      name: "matches workspace index jump on desktop via Mod+digit",
      event: { key: "2", code: "Digit2", metaKey: true },
      context: { isMac: true, usesDesktopBindings: true },
      action: "paseo.workspace.navigate.index",

      index: 2,
    },
    {
      name: "matches tab index jump on mac desktop via Cmd+Alt+digit",
      event: { key: "@", code: "Digit2", metaKey: true, altKey: true },
      context: { isMac: true, usesDesktopBindings: true },
      action: "paseo.workspace.tab.navigate.index",

      index: 2,
    },
    {
      name: "matches tab index jump on non-mac desktop via Alt+digit",
      event: { key: "2", code: "Digit2", altKey: true },
      context: { isMac: false, usesDesktopBindings: true },
      action: "paseo.workspace.tab.navigate.index",

      index: 2,
    },
    {
      name: "matches tab index jump on web via Alt+Shift+digit",
      event: { key: "@", code: "Digit2", altKey: true, shiftKey: true },
      context: { usesDesktopBindings: false },
      action: "paseo.workspace.tab.navigate.index",

      index: 2,
    },
    {
      name: "matches workspace relative navigation on web via Alt+[",
      event: { key: "[", code: "BracketLeft", altKey: true },
      context: { usesDesktopBindings: false },
      action: "paseo.workspace.previous",
    },
    {
      name: "matches workspace relative navigation on desktop via Mod+]",
      event: { key: "]", code: "BracketRight", ctrlKey: true },
      context: { usesDesktopBindings: true },
      action: "paseo.workspace.next",
    },
    {
      name: "matches tab relative navigation via Alt+Shift+]",
      event: { key: "}", code: "BracketRight", altKey: true, shiftKey: true },
      action: "paseo.workspace.tab.next",
    },
    {
      name: "matches tab relative navigation on macOS desktop via Cmd+Shift+[",
      event: { key: "{", code: "BracketLeft", metaKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: true },
      action: "paseo.workspace.tab.previous",
    },
    {
      name: "matches tab relative navigation on macOS desktop via Cmd+Shift+]",
      event: { key: "}", code: "BracketRight", metaKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: true },
      action: "paseo.workspace.tab.next",
    },
    {
      name: "matches Mod+T to open new tab",
      event: { key: "t", code: "KeyT", metaKey: true },
      context: { isMac: true },
      action: "paseo.workspace.tab.menu.open",
    },
    {
      name: "matches Alt+Shift+W to close current tab on web",
      event: { key: "W", code: "KeyW", altKey: true, shiftKey: true },
      context: { usesDesktopBindings: false },
      action: "paseo.workspace.tab.close-current",
    },
    {
      name: "matches Cmd+W to close current tab on mac desktop",
      event: { key: "w", code: "KeyW", metaKey: true },
      context: { isMac: true, usesDesktopBindings: true },
      action: "paseo.workspace.tab.close-current",
    },
    {
      name: "matches Ctrl+W to close current tab on non-mac desktop",
      event: { key: "w", code: "KeyW", ctrlKey: true },
      context: { isMac: false, usesDesktopBindings: true },
      action: "paseo.workspace.tab.close-current",
    },
    {
      name: "matches Ctrl+O to open project on non-mac",
      event: { key: "o", code: "KeyO", ctrlKey: true },
      context: { isMac: false },
      action: "paseo.project.open",
    },
    {
      name: "matches Ctrl+K for command center on non-mac",
      event: { key: "k", code: "KeyK", ctrlKey: true },
      context: { isMac: false },
      action: "paseo.command-center.toggle",
    },
    {
      name: "matches Cmd+Backslash to split pane right on macOS",
      event: { key: "\\", code: "Backslash", metaKey: true },
      context: { isMac: true },
      action: "paseo.workspace.pane.split.right",
    },
    {
      name: "matches Cmd+Shift+Backslash to split pane down on macOS",
      event: { key: "|", code: "Backslash", metaKey: true, shiftKey: true },
      context: { isMac: true },
      action: "paseo.workspace.pane.split.down",
    },
    {
      name: "matches Cmd+Shift+ArrowRight to focus pane right on macOS",
      event: { key: "ArrowRight", code: "ArrowRight", metaKey: true, shiftKey: true },
      context: { isMac: true },
      action: "paseo.workspace.pane.focus.right",
    },
    {
      name: "matches Ctrl+Shift+ArrowLeft to focus pane left on non-mac",
      event: { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "other" },
      action: "paseo.workspace.pane.focus.left",
    },
    {
      name: "matches Ctrl+Shift+ArrowRight to focus pane right on non-mac",
      event: { key: "ArrowRight", code: "ArrowRight", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "other" },
      action: "paseo.workspace.pane.focus.right",
    },
    {
      name: "matches Ctrl+Shift+ArrowUp to focus pane up on non-mac",
      event: { key: "ArrowUp", code: "ArrowUp", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "other" },
      action: "paseo.workspace.pane.focus.up",
    },
    {
      name: "matches Ctrl+Shift+ArrowDown to focus pane down on non-mac",
      event: { key: "ArrowDown", code: "ArrowDown", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "other" },
      action: "paseo.workspace.pane.focus.down",
    },
    {
      name: "matches Cmd+Shift+Alt+ArrowDown to move tab down on macOS",
      event: {
        key: "ArrowDown",
        code: "ArrowDown",
        metaKey: true,
        shiftKey: true,
        altKey: true,
      },
      context: { isMac: true },
      action: "paseo.workspace.pane.move-tab.down",
    },
    {
      name: "matches Cmd+Shift+Enter to maximize the pane on macOS",
      event: { key: "Enter", code: "Enter", metaKey: true, shiftKey: true },
      context: { isMac: true },
      action: "paseo.workspace.pane.maximize.toggle",
    },
    {
      name: "matches Ctrl+Shift+Enter to maximize the pane on non-mac",
      event: { key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "message-input" },
      action: "paseo.workspace.pane.maximize.toggle",
    },
    {
      name: "matches Cmd+Shift+W to close pane on macOS",
      event: { key: "W", code: "KeyW", metaKey: true, shiftKey: true },
      context: { isMac: true },
      action: "paseo.workspace.pane.close",
    },
    {
      name: "matches Cmd+B sidebar toggle on macOS",
      event: { key: "b", code: "KeyB", metaKey: true },
      context: { isMac: true },
      action: "paseo.sidebar.toggle.left",
    },
    {
      name: "routes Mod+. to toggle both sidebars on non-mac",
      event: { key: ".", code: "Period", ctrlKey: true },
      context: { isMac: false },
      action: "paseo.sidebar.toggle.both",
    },
    {
      name: "matches Dvorak logical Cmd+. to toggle both sidebars on macOS",
      event: { key: ".", code: "KeyE", metaKey: true },
      context: { isMac: true },
      action: "paseo.sidebar.toggle.both",
    },
    {
      name: "routes Mod+D to message-input action outside terminal",
      event: { key: "d", code: "KeyD", metaKey: true },
      context: { isMac: true, focusScope: "message-input" },
      action: "paseo.message-input.dictation-toggle",
    },
    {
      name: "toggles the model picker from the composer",
      event: { key: "/", code: "Slash", metaKey: true },
      context: { isMac: true, focusScope: "message-input" },
      action: "paseo.message-input.model-toggle",
    },
    {
      name: "toggles the model picker while its search field has focus",
      event: { key: "/", code: "Slash", metaKey: true },
      context: { isMac: true, focusScope: "editable" },
      action: "paseo.message-input.model-toggle",
    },
    {
      name: "cycles effort with the shifted slash character",
      event: { key: "?", code: "Slash", metaKey: true, shiftKey: true },
      context: { isMac: true, focusScope: "message-input" },
      action: "paseo.message-input.effort-cycle",
    },
    {
      name: "routes Shift+Tab to cycle agent mode from the message input",
      event: { key: "Tab", code: "Tab", shiftKey: true },
      context: { focusScope: "message-input" },
      action: "paseo.message-input.mode-cycle",
    },
    {
      name: "routes space to voice mute toggle outside editable scopes",
      event: { key: " ", code: "Space" },
      context: { focusScope: "other" },
      action: "paseo.message-input.voice-mute-toggle",
    },
    {
      name: "routes Escape to agent interrupt outside terminal focus",
      event: { key: "Escape", code: "Escape" },
      context: { focusScope: "message-input" },
      action: "paseo.agent.interrupt",
      preventDefault: false,
      stopPropagation: false,
    },
    {
      name: "routes Enter to confirm dictation in the composer while dictation is active",
      event: { key: "Enter", code: "Enter" },
      context: { focusScope: "message-input" },
      scopes: ["paseo.dictation"],
      action: "paseo.message-input.dictation-confirm",
    },
    {
      name: "routes Enter to confirm dictation from other focus while dictation is active",
      event: { key: "Enter", code: "Enter" },
      context: { focusScope: "other" },
      scopes: ["paseo.dictation"],
      action: "paseo.message-input.dictation-confirm",
    },
    // macOS rewrites event.key when Option is held (Option+T -> "†",
    // Option+[ -> "“", Option+Shift+W -> "„", etc.). Every Alt-bound
    // letter / bracket shortcut must still resolve.
    {
      name: "matches Cmd+Alt+T to cycle theme on macOS when Option substitutes event.key",
      event: { key: "\u2020", code: "KeyT", metaKey: true, altKey: true },
      context: { isMac: true },
      action: "paseo.theme.cycle",
    },
    {
      name: "matches Alt+Shift+[ to previous tab on macOS when Option substitutes event.key",
      event: { key: "\u201D", code: "BracketLeft", altKey: true, shiftKey: true },
      context: { isMac: true },
      action: "paseo.workspace.tab.previous",
    },
    {
      name: "matches Alt+Shift+] to next tab on macOS when Option substitutes event.key",
      event: { key: "\u2019", code: "BracketRight", altKey: true, shiftKey: true },
      context: { isMac: true },
      action: "paseo.workspace.tab.next",
    },
    {
      name: "matches Alt+[ to previous workspace on macOS web when Option substitutes event.key",
      event: { key: "\u201C", code: "BracketLeft", altKey: true },
      context: { isMac: true, usesDesktopBindings: false },
      action: "paseo.workspace.previous",
      preventDefault: true,
      stopPropagation: true,
    },
    {
      name: "matches Alt+] to next workspace on macOS web when Option substitutes event.key",
      event: { key: "\u2018", code: "BracketRight", altKey: true },
      context: { isMac: true, usesDesktopBindings: false },
      action: "paseo.workspace.next",
      preventDefault: true,
      stopPropagation: true,
    },
    {
      name: "matches Alt+Shift+W to close current tab on macOS web when Option substitutes event.key",
      event: { key: "\u201E", code: "KeyW", altKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: false },
      action: "paseo.workspace.tab.close-current",
    },
  ];

  it.each(matchingCases)("$name", (testCase) => {
    expectShortcutResolution(testCase);
  });

  describe("undo archive workspace", () => {
    it.each([
      { isMac: true, event: { key: "z", code: "KeyZ", metaKey: true } },
      { isMac: false, event: { key: "z", code: "KeyZ", ctrlKey: true } },
    ])("routes Cmd/Ctrl+Z outside text and terminals (mac: $isMac)", ({ isMac, event }) => {
      expectShortcutResolution({
        event,
        context: { isMac },
        action: "paseo.workspace.archive.undo",
      });
    });

    it.each(["editable", "message-input", "terminal"] as const)(
      "leaves Cmd+Z to the focused %s",
      (focusScope) => {
        expectNoShortcutResolution({
          event: { key: "z", code: "KeyZ", metaKey: true },
          context: { isMac: true, focusScope },
        });
      },
    );
  });

  it("leaves Escape to an editable field", () => {
    expectNoShortcutResolution({
      event: { key: "Escape", code: "Escape" },
      context: { focusScope: "editable" },
    });
  });

  const nonMatchingCases: NonMatchingShortcutCase[] = [
    {
      name: "does not keep old Mod+Alt+N binding",
      event: { key: "n", code: "KeyN", metaKey: true, altKey: true },
      context: { isMac: true },
    },
    {
      name: "does not match web Alt+Shift+T binding on desktop",
      event: { key: "T", code: "KeyT", altKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: true },
    },
    {
      name: "does not keep old Cmd+Shift+O open-project binding after rebind to Cmd+O",
      event: { key: "O", code: "KeyO", metaKey: true, shiftKey: true },
      context: { isMac: true },
    },
    {
      name: "does not keep old Ctrl+Shift+O open-project binding after rebind to Ctrl+O",
      event: { key: "O", code: "KeyO", ctrlKey: true, shiftKey: true },
      context: { isMac: false },
    },
    {
      name: "does not match question-mark shortcut inside editable scopes",
      event: { key: "?", code: "Slash", shiftKey: true },
      context: { focusScope: "message-input" },
    },
    {
      name: "does not switch project with Ctrl+P on non-mac while terminal is focused",
      event: { key: "p", code: "KeyP", ctrlKey: true },
      context: { isMac: false, focusScope: "terminal" },
    },
    {
      name: "does not switch project with Cmd+P while the command center is open",
      event: { key: "p", code: "KeyP", metaKey: true },
      context: { isMac: true, commandCenterOpen: true },
    },
    {
      name: "leaves Ctrl+Y to the terminal on non-mac",
      event: { key: "y", code: "KeyY", ctrlKey: true },
      context: { isMac: false, focusScope: "terminal" },
    },
    {
      name: "does not close tab with Ctrl+W on mac desktop (Cmd+W only)",
      event: { key: "w", code: "KeyW", ctrlKey: true },
      context: { isMac: true, usesDesktopBindings: true },
    },
    {
      name: "does not close tab with Ctrl+W on non-mac desktop when terminal is focused",
      event: { key: "w", code: "KeyW", ctrlKey: true },
      context: { isMac: false, usesDesktopBindings: true, focusScope: "terminal" },
    },
    {
      name: "leaves Ctrl+W to the command center search field on non-mac desktop",
      event: { key: "w", code: "KeyW", ctrlKey: true },
      context: {
        isMac: false,
        usesDesktopBindings: true,
        focusScope: "command-center",
        commandCenterOpen: true,
      },
    },
    {
      name: "does not switch tabs with Alt+Shift+] on mac desktop (Cmd+Shift+] only)",
      event: { key: "’", code: "BracketRight", altKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: true },
    },
    {
      name: "does not match Ctrl+T on mac (Cmd only)",
      event: { key: "t", code: "KeyT", ctrlKey: true },
      context: { isMac: true },
    },
    {
      name: "keeps mac Option+digit available for international text input",
      event: { key: "@", code: "Digit2", altKey: true },
      context: { isMac: true, usesDesktopBindings: true, focusScope: "message-input" },
    },
    {
      name: "does not match Ctrl+K for command center on non-mac in terminal",
      event: { key: "k", code: "KeyK", ctrlKey: true },
      context: { isMac: false, focusScope: "terminal" },
    },
    {
      name: "does not bind Ctrl+B on non-mac while terminal is focused",
      event: { key: "b", code: "KeyB", ctrlKey: true },
      context: { isMac: false, focusScope: "terminal" },
    },
    {
      name: "does not route message-input actions when terminal is focused",
      event: { key: "d", code: "KeyD", metaKey: true },
      context: { isMac: true, focusScope: "terminal" },
    },
    {
      name: "does not cycle agent mode outside the message input",
      event: { key: "Tab", code: "Tab", shiftKey: true },
      context: { focusScope: "other" },
    },
    {
      name: "does not repeat agent mode cycling while Shift+Tab is held",
      event: { key: "Tab", code: "Tab", shiftKey: true, repeat: true },
      context: { focusScope: "message-input" },
    },
    {
      name: "does not bind Cmd+Enter as a rebindable message queue shortcut",
      event: { key: "Enter", code: "Enter", metaKey: true },
      context: { isMac: true, focusScope: "message-input" },
    },
    {
      name: "does not bind Ctrl+Enter as a rebindable message queue shortcut",
      event: { key: "Enter", code: "Enter", ctrlKey: true },
      context: { isMac: false, focusScope: "message-input" },
    },
    {
      name: "does not interrupt agent when terminal is focused",
      event: { key: "Escape", code: "Escape" },
      context: { focusScope: "terminal" },
    },
    {
      name: "does not interrupt agent when command center is open",
      event: { key: "Escape", code: "Escape" },
      context: { commandCenterOpen: true },
    },
    {
      name: "does not claim Enter for dictation confirmation when dictation is inactive",
      event: { key: "Enter", code: "Enter" },
      context: { isMac: true, focusScope: "message-input" },
    },
    {
      name: "does not claim Enter in editable surfaces even while dictation is active",
      event: { key: "Enter", code: "Enter" },
      context: { isMac: true, focusScope: "editable" },
      scopes: ["paseo.dictation"],
    },
    {
      name: "leaves Ctrl+Shift+Enter to a focused terminal",
      event: { key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "terminal" },
    },
    {
      name: "does not bind pane shortcuts on non-mac platforms",
      event: { key: "\\", code: "Backslash", ctrlKey: true },
      context: { isMac: false },
    },
    {
      name: "keeps Cmd+Shift+ArrowRight available for message input selection",
      event: { key: "ArrowRight", code: "ArrowRight", metaKey: true, shiftKey: true },
      context: { isMac: true, focusScope: "message-input" },
    },
    {
      name: "keeps Cmd+Shift+ArrowLeft available for generic editable selection",
      event: { key: "ArrowLeft", code: "ArrowLeft", metaKey: true, shiftKey: true },
      context: { isMac: true, focusScope: "editable" },
    },
    {
      name: "keeps space typing available in message input",
      event: { key: " ", code: "Space" },
      context: { focusScope: "message-input" },
    },
    {
      name: "keeps Dvorak Cmd+V available for paste in message input",
      event: { key: "v", code: "Period", metaKey: true },
      context: { isMac: true, usesDesktopBindings: true, focusScope: "message-input" },
    },
    // Sanity: the macOS Option-substitution fallback must still respect
    // modifier checks — pressing Option+T alone (no Cmd) must not trigger
    // the Cmd+Alt+T theme-cycle binding.
    {
      name: "does not focus pane with Ctrl+Shift+Arrow in message-input on non-mac",
      event: { key: "ArrowLeft", code: "ArrowLeft", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "message-input" },
    },
    {
      name: "does not focus pane with Ctrl+Shift+Arrow in editable fields on non-mac",
      event: { key: "ArrowRight", code: "ArrowRight", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "editable" },
    },
    {
      name: "does not focus pane with Ctrl+Shift+Arrow in terminal on non-mac",
      event: { key: "ArrowUp", code: "ArrowUp", ctrlKey: true, shiftKey: true },
      context: { isMac: false, focusScope: "terminal" },
    },
    {
      name: "does not focus pane with Ctrl+Shift+Arrow while command center is open on non-mac",
      event: { key: "ArrowDown", code: "ArrowDown", ctrlKey: true, shiftKey: true },
      context: { isMac: false, commandCenterOpen: true, focusScope: "other" },
    },
    {
      name: "does not cycle theme on macOS when Cmd is missing (Alt+T alone)",
      event: { key: "\u2020", code: "KeyT", altKey: true },
      context: { isMac: true },
    },
  ];

  it.each(nonMatchingCases)("$name", (testCase) => {
    expectNoShortcutResolution(testCase);
  });

  // A rebound pane-focus shortcut has to fire wherever the user is typing.
  // Its default combo carries `editable: false` so that Cmd+Shift+Arrow keeps
  // selecting text (the two cases above), and that guard describes the default
  // combo rather than the action, so it must not survive the rebind.
  describe("a rebound pane-focus shortcut", () => {
    const PANE_FOCUS_DOWN_BINDING = "workspace-pane-focus-down-cmd-shift-down";
    // macOS emits U+2206 for Option+J; the stored combo comes from the code.
    const altJ = { key: "\u2206", code: "KeyJ", altKey: true };

    it.each(["message-input", "editable"] as const)("fires with %s focused", (focusScope) => {
      const result = resolveShortcut({
        event: altJ,
        context: { isMac: true, focusScope },
        overrides: { [PANE_FOCUS_DOWN_BINDING]: "Alt+J" },
      });

      expect(result.match?.action).toBe("paseo.workspace.pane.focus.down");
    });

    it("still fires outside a text field", () => {
      const result = resolveShortcut({
        event: altJ,
        context: { isMac: true, focusScope: "other" },
        overrides: { [PANE_FOCUS_DOWN_BINDING]: "Alt+J" },
      });

      expect(result.match?.action).toBe("paseo.workspace.pane.focus.down");
    });

    it.each([
      {
        combo: "J",
        event: { key: "j", code: "KeyJ" },
      },
      {
        combo: "Shift+J",
        event: { key: "J", code: "KeyJ", shiftKey: true },
      },
    ])(
      "preserves editable: false when rebound to printable $combo instead of firing while typing",
      ({ combo, event }) => {
        const overrides = { [PANE_FOCUS_DOWN_BINDING]: combo };

        for (const focusScope of ["message-input", "editable"] as const) {
          const blocked = resolveShortcut({
            event,
            context: { isMac: true, focusScope },
            overrides,
          });
          expect(blocked.match).toBeNull();
        }

        const outside = resolveShortcut({
          event,
          context: { isMac: true, focusScope: "other" },
          overrides,
        });
        expect(outside.match?.action).toBe("paseo.workspace.pane.focus.down");
      },
    );
  });

  describe("printable-key editable guard enforcement (D522)", () => {
    it.each([
      { combo: "J", event: { key: "j", code: "KeyJ" } },
      { combo: "Shift+J", event: { key: "J", code: "KeyJ", shiftKey: true } },
      { combo: "Space", event: { key: " ", code: "Space" } },
      { combo: "-", event: { key: "-", code: "Minus" } },
    ])(
      "enforces editable: false when a shortcut without an editable guard is rebound to $combo",
      ({ combo, event }) => {
        const overrides = { "workspace-tab-new-cmd-t-mac": combo };

        for (const focusScope of ["message-input", "editable"] as const) {
          expect(
            resolveShortcut({
              event,
              context: { isMac: true, focusScope },
              overrides,
            }).match,
          ).toBeNull();
        }

        expect(
          resolveShortcut({
            event,
            context: { isMac: true, focusScope: "other" },
            overrides,
          }).match?.action,
        ).toBe("paseo.workspace.tab.menu.open");
      },
    );

    it("does not enforce editable: false when rebound to non-printable keys like Shift+Tab or Enter", () => {
      const tabOverrides = {
        "workspace-tab-new-cmd-t-mac": "Shift+Tab",
      };
      expect(
        resolveShortcut({
          event: { key: "Tab", code: "Tab", shiftKey: true },
          context: { isMac: true, focusScope: "editable" },
          overrides: tabOverrides,
        }).match?.action,
      ).toBe("paseo.workspace.tab.menu.open");

      const enterOverrides = {
        "workspace-tab-new-cmd-t-mac": "Enter",
      };
      expect(
        resolveShortcut({
          event: { key: "Enter", code: "Enter" },
          context: { isMac: true, focusScope: "editable" },
          overrides: enterOverrides,
        }).match?.action,
      ).toBe("paseo.workspace.tab.menu.open");
    });

    it("blocks Command Center and Terminal when command-center-toggle is rebound to printable J", () => {
      const overrides = {
        "command-center-toggle-cmd-k-mac": "J",
        "command-center-toggle-ctrl-k-non-mac": "J",
      };
      const pressJ = { key: "j", code: "KeyJ" };

      expect(
        resolveShortcut({
          event: pressJ,
          context: { isMac: true, commandCenterOpen: true, focusScope: "command-center" },
          overrides,
        }).match,
      ).toBeNull();

      expect(
        resolveShortcut({
          event: pressJ,
          context: { isMac: true, commandCenterOpen: false, focusScope: "terminal" },
          overrides,
        }).match,
      ).toBeNull();

      expect(
        resolveShortcut({
          event: pressJ,
          context: { isMac: false, commandCenterOpen: false, focusScope: "terminal" },
          overrides,
        }).match,
      ).toBeNull();

      expect(
        resolveShortcut({
          event: pressJ,
          context: { isMac: true, commandCenterOpen: false, focusScope: "other" },
          overrides,
        }).match?.action,
      ).toBe("paseo.command-center.toggle");
    });
  });

  it("prefers advancing chord candidates over single-combo matches on the same prefix", () => {
    const keys = createKeys({ "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+W S" });
    const context = { isMac: false, usesDesktopBindings: true };

    const firstResult = keys.press({ key: "w", code: "KeyW", ctrlKey: true }, context);

    expect(firstResult.match).toBeNull();
    expect(firstResult.preventDefault).toBe(true);
    expect(firstResult.chordPending).toBe(true);

    const secondResult = keys.press({ key: "s", code: "KeyS" }, context);

    expect(secondResult.match).toEqual({
      action: "paseo.workspace.terminal.new",
      index: undefined,
    });
    expect(secondResult.preventDefault).toBe(true);
    expect(secondResult.stopPropagation).toBe(true);
    expect(secondResult.chordPending).toBe(false);
    keys.dispose();
  });

  it("resolves a browser-origin shortcut with browser focus instead of host focus", () => {
    expectShortcutResolution({
      event: { key: "t", code: "KeyT", ctrlKey: true },
      context: { usesDesktopBindings: true, focusScope: "browser" },
      action: "paseo.workspace.tab.menu.open",
    });
  });

  it("completes a chord whose second step carries a modifier", () => {
    const keys = createKeys({ "command-center-toggle-ctrl-k-non-mac": "Ctrl+K Ctrl+J" });
    const context = { isMac: false, usesDesktopBindings: true };

    // The browser emits a keydown for the bare Control key before every combo,
    // so the stream for Ctrl+K, release, Ctrl+J is four keydowns, not two.
    keys.press({ key: "Control", code: "ControlLeft", ctrlKey: true }, context);
    const firstStep = keys.press({ key: "k", code: "KeyK", ctrlKey: true }, context);
    expect(firstStep.chordPending).toBe(true);

    keys.press({ key: "Control", code: "ControlLeft", ctrlKey: true }, context);
    const secondStep = keys.press({ key: "j", code: "KeyJ", ctrlKey: true }, context);

    expect(secondStep.match?.action).toBe("paseo.command-center.toggle");
    keys.dispose();
  });

  it("resets a pending chord after its timeout", () => {
    vi.useFakeTimers();
    const keys = createKeys({ "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+W S" });
    const context = { isMac: false, usesDesktopBindings: true };

    const result = keys.press({ key: "w", code: "KeyW", ctrlKey: true }, context);

    expect(result.match).toBeNull();
    expect(result.preventDefault).toBe(true);
    expect(result.chordPending).toBe(true);

    vi.advanceTimersByTime(1500);

    expect(keys.press({ key: "s", code: "KeyS" }, context).match).toBeNull();
    keys.dispose();
    vi.useRealTimers();
  });
});

describe("shortcut sections", () => {
  const helpCases: HelpSectionCase[] = [
    {
      name: "uses web defaults for workspace and tab jump",
      context: { isMac: true, usesDesktopBindings: false },
      expectedKeys: {
        "paseo.project.open": ["mod", "O"],
        "paseo.workspace.tab.menu.open": ["mod", "T"],
        "paseo.workspace.navigate.index": ["alt", "1-9"],
        "paseo.workspace.tab.navigate.index": ["alt", "shift", "1-9"],
        "paseo.workspace.tab.close-current": ["alt", "shift", "W"],
        "paseo.workspace.pane.split.right": ["mod", "\\"],
        "paseo.workspace.pane.close": ["mod", "shift", "W"],
        "paseo.message-input.mode-cycle": ["shift", "Tab"],
        "paseo.message-input.model-toggle": ["mod", "/"],
        "paseo.message-input.effort-cycle": ["mod", "shift", "/"],
      },
    },
    {
      name: "uses desktop defaults for workspace and tab jump",
      context: { isMac: true, usesDesktopBindings: true },
      expectedKeys: {
        "paseo.project.open": ["mod", "O"],
        "paseo.workspace.new": ["mod", "N"],
        "paseo.workspace.tab.menu.open": ["mod", "T"],
        "paseo.workspace.navigate.index": ["mod", "1-9"],
        "paseo.workspace.tab.navigate.index": ["mod", "alt", "1-9"],
        // Derived from `combo: "Cmd+W"`, so the token is `mod`. This binding is
        // mac-only and `formatShortcut` renders `mod` and `meta` both as ⌘.
        "paseo.workspace.tab.close-current": ["mod", "W"],
        "paseo.workspace.pane.split.right": ["mod", "\\"],
        "paseo.workspace.pane.close": ["mod", "shift", "W"],
      },
    },
    {
      name: "uses non-mac desktop defaults for tab jump and close tab",
      context: { isMac: false, usesDesktopBindings: true },
      expectedKeys: {
        // Formats as Ctrl+1-9, like the `mod` token it replaced.
        "paseo.workspace.navigate.index": ["ctrl", "1-9"],
        "paseo.workspace.tab.navigate.index": ["alt", "1-9"],
        "paseo.workspace.tab.close-current": ["ctrl", "W"],
      },
    },
    {
      name: "uses ctrl+b for the left sidebar and ctrl+period for both sidebars on non-mac",
      context: { isMac: false, usesDesktopBindings: false },
      // Derived from `combo: "Ctrl+B"` / `"Ctrl+."`. Both bindings are non-mac
      // only and `formatShortcut` labels `ctrl` and `mod` both "Ctrl" there.
      expectedKeys: {
        "paseo.sidebar.toggle.left": ["ctrl", "B"],
        "paseo.sidebar.toggle.both": ["ctrl", "."],
      },
    },
  ];

  it.each(helpCases)("$name", ({ context, expectedKeys }) => {
    const sections = sectionsFor(context);

    for (const [actionId, keys] of Object.entries(expectedKeys)) {
      expect(findRow(sections, actionId)?.chord).toEqual([keys]);
    }
  });

  describe("rows derive their keys from the binding that fires", () => {
    const macDesktop = { isMac: true, usesDesktopBindings: true };
    const NEW_WORKSPACE_BINDING = "workspace-new-cmd-n-mac";
    const MAC_INDEX_BINDING = "workspace-navigate-index-cmd-digit-mac";
    const PANE_FOCUS_LEFT_BINDING = "workspace-pane-focus-left-cmd-shift-left";
    const SHOW_SHORTCUTS_BINDING = "shortcuts-dialog-toggle-question-mark";

    function rowChord(overrides: ShortcutOverrides, actionId: string) {
      return findRow(sectionsFor(macDesktop, overrides), actionId)?.chord ?? null;
    }

    // The reported bug: the cheat sheet advertised the shipped default no matter
    // what the user had rebound the shortcut to.
    it("shows the override, not the shipped default", () => {
      expect(rowChord({}, "paseo.workspace.new")).toEqual([["mod", "N"]]);
      expect(rowChord({ [NEW_WORKSPACE_BINDING]: "Cmd+Shift+K" }, "paseo.workspace.new")).toEqual([
        ["mod", "shift", "K"],
      ]);
    });

    it("shows every step of a multi-step chord override", () => {
      expect(rowChord({ [NEW_WORKSPACE_BINDING]: "Cmd+K Cmd+N" }, "paseo.workspace.new")).toEqual([
        ["mod", "K"],
        ["mod", "N"],
      ]);
    });

    it("reports an unassigned row as having no keys at all", () => {
      expect(
        rowChord({ [NEW_WORKSPACE_BINDING]: UNASSIGNED_COMBO }, "paseo.workspace.new"),
      ).toBeNull();
    });

    it("returns to the shipped default once the override is cleared", () => {
      expect(rowChord({ [NEW_WORKSPACE_BINDING]: "Cmd+Shift+K" }, "paseo.workspace.new")).toEqual([
        ["mod", "shift", "K"],
      ]);
      expect(rowChord({}, "paseo.workspace.new")).toEqual([["mod", "N"]]);
    });

    it("lists a rebindable pane-maximize row on macOS and elsewhere", () => {
      const maximize = "paseo.workspace.pane.maximize.toggle";
      const nonMac = { isMac: false, usesDesktopBindings: false };

      expect(rowChord({}, maximize)).toEqual([["mod", "shift", "Enter"]]);
      expect(findRow(sectionsFor(nonMac), maximize)?.chord).toEqual([["ctrl", "shift", "Enter"]]);
    });

    it("lists pane-focus rows on macOS and non-mac", () => {
      const nonMac = { isMac: false, usesDesktopBindings: false };

      expect(findRow(sectionsFor(nonMac), "paseo.workspace.pane.focus.left")?.chord).toEqual([
        ["ctrl", "shift", "Left"],
      ]);
      expect(findRow(sectionsFor(nonMac), "paseo.workspace.pane.focus.right")?.chord).toEqual([
        ["ctrl", "shift", "Right"],
      ]);
      expect(findRow(sectionsFor(nonMac), "paseo.workspace.pane.focus.up")?.chord).toEqual([
        ["ctrl", "shift", "Up"],
      ]);
      expect(findRow(sectionsFor(nonMac), "paseo.workspace.pane.focus.down")?.chord).toEqual([
        ["ctrl", "shift", "Down"],
      ]);
    });

    // An arrow override used to render as the raw `ARROWLEFT` code, because the
    // display path uppercased key names past the table that maps them to arrows.
    it("renders an arrow override as an arrow", () => {
      const chord = rowChord(
        { [PANE_FOCUS_LEFT_BINDING]: "Cmd+Alt+ArrowLeft" },
        "paseo.workspace.pane.focus.left",
      );
      expect(chord).toEqual([["mod", "alt", "Left"]]);
      expect(formatShortcut(chord?.[0] ?? [], "mac")).toBe("⌥⌘←");
    });

    it("keeps the wildcard token on the index-jump row", () => {
      expect(rowChord({}, "paseo.workspace.navigate.index")).toEqual([["mod", "1-9"]]);
    });

    it("keeps the bare ? on the show-shortcuts row rather than deriving Shift+?", () => {
      expect(rowChord({}, "paseo.shortcuts-dialog.toggle")).toEqual([["?"]]);
    });

    it("keeps the digit range readable when the index jump is rebound", () => {
      expect(
        rowChord({ [MAC_INDEX_BINDING]: "Ctrl+Digit" }, "paseo.workspace.navigate.index"),
      ).toEqual([["ctrl", "1-9"]]);
    });

    it("replaces the default-only ? when show shortcuts is rebound", () => {
      expect(
        rowChord({ [SHOW_SHORTCUTS_BINDING]: "Cmd+K" }, "paseo.shortcuts-dialog.toggle"),
      ).toEqual([["mod", "K"]]);
    });

    it("still renders close-tab as ⌘W", () => {
      const chord = rowChord({}, "paseo.workspace.tab.close-current");
      expect(formatShortcut(chord?.[0] ?? [], "mac")).toBe("⌘W");
    });

    it("still renders the sidebar toggles as Ctrl+B and Ctrl+. on non-mac", () => {
      const sections = sectionsFor({ isMac: false, usesDesktopBindings: false });
      const left = findRow(sections, "paseo.sidebar.toggle.left")?.chord;
      const both = findRow(sections, "paseo.sidebar.toggle.both")?.chord;
      expect(formatShortcut(left?.[0] ?? [], "non-mac")).toBe("Ctrl+B");
      expect(formatShortcut(both?.[0] ?? [], "non-mac")).toBe("Ctrl+.");
    });
  });

  it("resolves section titles, row labels and notes through the caller's translate", () => {
    const sections = sectionsFor({ isMac: true, usesDesktopBindings: true });
    const workspaces = sections.find((section) => section.id === "workspaces");
    const layout = sections.find((section) => section.id === "layout");
    const openProject = findRow(sections, "paseo.project.open");
    const cycleAgentMode = findRow(sections, "paseo.message-input.mode-cycle");
    const showShortcuts = findRow(sections, "paseo.shortcuts-dialog.toggle");

    expect(workspaces?.title).toBe("t:settings.shortcuts.sections.workspaces");
    expect(layout?.title).toBe("t:settings.shortcuts.sections.layout");
    expect(openProject?.label).toBe("t:settings.shortcuts.help.openProject");
    expect(cycleAgentMode?.label).toBe("t:settings.shortcuts.help.cycleAgentMode");
    expect(showShortcuts?.note).toBe("t:settings.shortcuts.helpNotes.showKeyboardShortcuts");
  });

  it("lists given sections after core's, without rows that have no binding", () => {
    const core = createRecordingCoreRegistries();
    core.actions.registerAction({ id: "inbox.open", title: "Open Inbox" });
    core.actions.registerAction({ id: "inbox.refresh", title: "Refresh" });
    core.keybindings.registerBinding({
      id: "inbox.open",
      actionId: "inbox.open",
      combo: "Mod+Shift+I",
    });
    const sections = buildShortcutSections({
      bindings: core.keybindings.getBindings(),
      platform: { isMac: true, usesDesktopBindings: true },
      translate,
      sections: [
        {
          id: "plugin:inbox",
          title: "Inbox",
          rows: [
            { actionId: "inbox.open", label: "Open Inbox" },
            { actionId: "inbox.refresh", label: "Refresh" },
          ],
        },
      ],
    });

    expect(sections.at(-1)).toMatchObject({
      id: "plugin:inbox",
      title: "Inbox",
      rows: [{ id: "inbox.open", label: "Open Inbox" }],
    });
  });

  // A row edits one binding, so an action with two keys needs two rows or the
  // second key is invisible and cannot be rebound.
  it("lists a row for each non-silent binding of a core action with several, the first under the action id", () => {
    const core = createRecordingCoreRegistries();
    core.keybindings.registerBinding({
      id: "sidebar-toggle-right-alt-e",
      actionId: "paseo.sidebar.toggle.right",
      combo: "Alt+E",
      when: { mac: true, commandCenter: false },
    });
    const rows = buildShortcutSections({
      bindings: core.keybindings.getBindings(),
      platform: { isMac: true, usesDesktopBindings: true },
      translate,
    })
      .flatMap((section) => section.rows)
      .filter((row) => row.binding.actionId === "paseo.sidebar.toggle.right");

    expect(rows.map((row) => row.binding.id)).toEqual([
      "sidebar-toggle-right-cmd-e-mac",
      "sidebar-toggle-right-alt-e",
    ]);
    expect(rows.map((row) => row.id)).toEqual([
      "paseo.sidebar.toggle.right",
      "paseo.sidebar.toggle.right#sidebar-toggle-right-alt-e",
    ]);
    expect(new Set(rows.map((row) => row.label)).size).toBe(1);
    core.keybindings.dispose();
  });

  it("lists a row for each binding of a plugin action", () => {
    const core = createRecordingCoreRegistries();
    core.actions.registerAction({ id: "inbox.answer", title: "Answer decision" });
    core.keybindings.registerBinding({
      id: "inbox.answer",
      actionId: "inbox.answer",
      combo: "L",
    });
    core.keybindings.registerBinding({
      id: "inbox.answer-enter",
      actionId: "inbox.answer",
      combo: "Enter",
    });
    const sections = buildShortcutSections({
      bindings: core.keybindings.getBindings(),
      platform: { isMac: true, usesDesktopBindings: true },
      translate,
      sections: [
        {
          id: "plugin:inbox",
          title: "Inbox",
          rows: [{ actionId: "inbox.answer", label: "Answer decision" }],
        },
      ],
    });

    expect(
      sections.at(-1)?.rows.map((row) => ({ id: row.id, key: row.binding.id, label: row.label })),
    ).toEqual([
      { id: "inbox.answer", key: "inbox.answer", label: "Answer decision" },
      {
        id: "inbox.answer#inbox.answer-enter",
        key: "inbox.answer-enter",
        label: "Answer decision",
      },
    ]);
  });

  function listedRowIds(platform: Parameters<typeof sectionsFor>[0]): string[] {
    return sectionsFor(platform).flatMap((section) => section.rows.map((row) => row.id));
  }

  // Settings lists the registry, so a core binding with no row would be a
  // shortcut nobody can see or rebind.
  it("gives every core action with a binding a row on some platform", () => {
    const platforms = [
      { isMac: true, usesDesktopBindings: true },
      { isMac: false, usesDesktopBindings: true },
      { isMac: true, usesDesktopBindings: false },
      { isMac: false, usesDesktopBindings: false },
    ];
    const listed = new Set(platforms.flatMap(listedRowIds));
    const bound = new Set(effectiveBindings().map((binding) => binding.actionId));
    // Confirming dictation reuses Enter while dictating; it is not a shortcut to rebind.
    bound.delete("paseo.message-input.dictation-confirm");

    expect([...bound].filter((actionId) => !listed.has(actionId))).toEqual([]);
  });

  it("leads the general section with the command center and file search", () => {
    const sections = sectionsFor({ isMac: true, usesDesktopBindings: true });

    expect(sections[0]?.id).toBe("general");
    expect(sections[0]?.rows.slice(0, 2).map((row) => row.id)).toEqual([
      "paseo.command-center.toggle",
      "paseo.command-center.files",
    ]);
  });

  it("reuses the project-picker binding ids for rebindable file search", () => {
    const macRow = findRow(
      sectionsFor({ isMac: true, usesDesktopBindings: true }),
      "paseo.command-center.files",
    );
    const nonMacRow = findRow(
      sectionsFor({ isMac: false, usesDesktopBindings: true }),
      "paseo.command-center.files",
    );
    expect(macRow?.binding.id).toBe("workspace-project-pick-cmd-p-mac");
    expect(nonMacRow?.binding.id).toBe("workspace-project-pick-ctrl-p-non-mac");
    expect(macRow?.chord).not.toBeNull();
  });

  it("does not expose Enter send behavior as rebindable shortcut rows", () => {
    const rows = sectionsFor({ isMac: true, usesDesktopBindings: true }).flatMap(
      (section) => section.rows,
    );

    expect(rows.filter((row) => /send|queue/.test(row.id))).toEqual([]);
    expect(effectiveBindings().filter((binding) => /send|queue/.test(binding.actionId))).toEqual(
      [],
    );
  });
});

describe("getWorkspaceIndexJumpModifierKey", () => {
  const MAC_INDEX_BINDING = "workspace-navigate-index-cmd-digit-mac";

  it("uses Alt on web, regardless of OS", () => {
    expect(
      getWorkspaceIndexJumpModifierKey(
        { isMac: true, usesDesktopBindings: false },
        effectiveBindings(),
      ),
    ).toBe("Alt");
    expect(
      getWorkspaceIndexJumpModifierKey(
        { isMac: false, usesDesktopBindings: false },
        effectiveBindings(),
      ),
    ).toBe("Alt");
  });

  it("uses Cmd (Meta) on desktop Mac, not Control or Alt", () => {
    expect(
      getWorkspaceIndexJumpModifierKey(
        { isMac: true, usesDesktopBindings: true },
        effectiveBindings(),
      ),
    ).toBe("Meta");
  });

  it("uses Ctrl on desktop non-Mac, not Meta or Alt", () => {
    expect(
      getWorkspaceIndexJumpModifierKey(
        { isMac: false, usesDesktopBindings: true },
        effectiveBindings(),
      ),
    ).toBe("Control");
  });

  it("derives the modifier from the effective binding, not the platform", () => {
    const bindings = effectiveBindings({ [MAC_INDEX_BINDING]: "Alt+Digit" });
    expect(
      getWorkspaceIndexJumpModifierKey({ isMac: true, usesDesktopBindings: true }, bindings),
    ).toBe("Alt");
  });

  it("suppresses the badges when the jump shortcut is unassigned", () => {
    const bindings = effectiveBindings({ [MAC_INDEX_BINDING]: UNASSIGNED_COMBO });
    expect(
      getWorkspaceIndexJumpModifierKey({ isMac: true, usesDesktopBindings: true }, bindings),
    ).toBeNull();
  });

  it("suppresses the badges when the jump shortcut is rebound to one concrete digit", () => {
    // Capture can only ever produce a concrete digit, never the 1-9 wildcard,
    // so the badges would advertise eight workspaces that no longer respond.
    const bindings = effectiveBindings({ [MAC_INDEX_BINDING]: "Cmd+3" });
    expect(
      getWorkspaceIndexJumpModifierKey({ isMac: true, usesDesktopBindings: true }, bindings),
    ).toBeNull();
  });

  it("suppresses the badges for a multi-step chord", () => {
    const bindings = effectiveBindings({ [MAC_INDEX_BINDING]: "Cmd+K Cmd+Digit" });
    expect(
      getWorkspaceIndexJumpModifierKey({ isMac: true, usesDesktopBindings: true }, bindings),
    ).toBeNull();
  });

  it("suppresses the badges when the combo needs a second modifier", () => {
    const bindings = effectiveBindings({ [MAC_INDEX_BINDING]: "Cmd+Shift+Digit" });
    expect(
      getWorkspaceIndexJumpModifierKey({ isMac: true, usesDesktopBindings: true }, bindings),
    ).toBeNull();
  });
});

describe("unassigned shortcuts", () => {
  const TAB_NEW_BINDING = "workspace-tab-new-ctrl-t-non-mac";
  const desktopNonMac = { isMac: false, usesDesktopBindings: true };

  describe("matching", () => {
    it("dispatches a captured Russian letter shortcut on the same key", () => {
      const event = keyboardInput({ key: "и", code: "KeyB", ctrlKey: true });
      const combo = keyboardEventToComboString(event as KeyboardEvent);
      expect(combo).toBe("Ctrl+B");
      const overrides = {
        "sidebar-toggle-left-ctrl-period-non-mac": combo!,
      };

      expect(resolveShortcut({ event, context: desktopNonMac, overrides }).match?.action).toBe(
        "paseo.sidebar.toggle.left",
      );
    });

    it("dispatches a recorded dotted-uppercase letter with Shift held", () => {
      const event = keyboardInput({ key: "İ", code: "KeyS", ctrlKey: true, shiftKey: true });
      const combo = keyboardEventToComboString(event as KeyboardEvent);
      expect(combo).toBe("Ctrl+Shift+S");
      const overrides = {
        "sidebar-toggle-left-ctrl-period-non-mac": combo!,
      };
      expect(resolveShortcut({ event, context: desktopNonMac, overrides }).match?.action).toBe(
        "paseo.sidebar.toggle.left",
      );
    });

    it.each(["и", "И", "β", "ش", "ב", "é"])(
      "matches default and recorded letter bindings for unsupported letter %s",
      (key) => {
        const event = keyboardInput({ key, code: "KeyB", ctrlKey: true });
        expectShortcutResolution({
          event,
          context: desktopNonMac,
          action: "paseo.sidebar.toggle.left",
        });
        const combo = keyboardEventToComboString(event as KeyboardEvent);
        expect(combo).toBe("Ctrl+B");
        expect(
          resolveShortcut({
            event,
            context: desktopNonMac,
            overrides: {
              "sidebar-toggle-left-ctrl-period-non-mac": combo!,
            },
          }).match?.action,
        ).toBe("paseo.sidebar.toggle.left");
      },
    );

    it.each(["v", "†", "Dead", "Unidentified", ""])(
      "does not match an unrelated character or named key %s by physical letter",
      (key) => {
        expectNoShortcutResolution({
          event: { key, code: "KeyB", ctrlKey: true },
          context: desktopNonMac,
        });
      },
    );

    it("does not match non-letter bindings by physical key for unsupported letters", () => {
      expectNoShortcutResolution({
        event: { key: "ю", code: "Period", ctrlKey: true },
        context: desktopNonMac,
      });
    });

    it("dispatches a captured Dvorak binding on the same logical key", () => {
      const event = keyboardInput({ key: "b", code: "KeyN", metaKey: true });
      const combo = keyboardEventToComboString(event as KeyboardEvent);
      expect(combo).toBe("Cmd+B");
      const overrides = { "sidebar-toggle-left-mac-cmd-b": combo! };

      expect(
        resolveShortcut({ event, context: { isMac: true, usesDesktopBindings: true }, overrides })
          .match?.action,
      ).toBe("paseo.sidebar.toggle.left");
      expect(
        resolveShortcut({
          event: { key: "x", code: "KeyB", metaKey: true },
          context: { isMac: true, usesDesktopBindings: true },
          overrides,
        }).match,
      ).toBeNull();
    });

    it("stops matching a shortcut the user unassigned", () => {
      const overrides = { [TAB_NEW_BINDING]: UNASSIGNED_COMBO };

      const result = resolveShortcut({
        event: { key: "t", code: "KeyT", ctrlKey: true },
        context: desktopNonMac,
        overrides,
      });

      expect(result.match).toBeNull();
    });

    it("leaves other shortcuts firing when one is unassigned", () => {
      const overrides = { [TAB_NEW_BINDING]: UNASSIGNED_COMBO };

      const reopenResult = resolveShortcut({
        event: { key: "t", code: "KeyT", ctrlKey: true, shiftKey: true },
        context: desktopNonMac,
        overrides,
      });
      const terminalResult = resolveShortcut({
        event: { key: "~", code: "Backquote", ctrlKey: true, shiftKey: true },
        context: desktopNonMac,
        overrides,
      });

      expect(reopenResult.match?.action).toBe("paseo.workspace.tab.reopen-closed");
      expect(terminalResult.match?.action).toBe("paseo.workspace.terminal.new");
    });

    it("restores the default when the override is removed", () => {
      const overrides = {};

      const result = resolveShortcut({
        event: { key: "t", code: "KeyT", ctrlKey: true },
        context: desktopNonMac,
        overrides,
      });

      expect(result.match?.action).toBe("paseo.workspace.tab.menu.open");
    });

    it("treats a stored empty combo as unassigned too", () => {
      const overrides = { [TAB_NEW_BINDING]: "" };

      const result = resolveShortcut({
        event: { key: "t", code: "KeyT", ctrlKey: true },
        context: desktopNonMac,
        overrides,
      });

      expect(result.match).toBeNull();
    });

    it("keeps rebinding to a real combo working", () => {
      const overrides = { [TAB_NEW_BINDING]: "Ctrl+Y" };

      expect(
        resolveShortcut({
          event: { key: "y", code: "KeyY", ctrlKey: true },
          context: desktopNonMac,
          overrides,
        }).match?.action,
      ).toBe("paseo.workspace.tab.menu.open");
      expect(
        resolveShortcut({
          event: { key: "t", code: "KeyT", ctrlKey: true },
          context: desktopNonMac,
          overrides,
        }).match,
      ).toBeNull();
    });

    it("falls back to the default for a non-string stored value", () => {
      // Storage is unvalidated JSON, so a corrupt value must not throw.
      const overrides = { [TAB_NEW_BINDING]: 42 } as unknown as ShortcutOverrides;

      const result = resolveShortcut({
        event: { key: "t", code: "KeyT", ctrlKey: true },
        context: desktopNonMac,
        overrides,
      });

      expect(result.match?.action).toBe("paseo.workspace.tab.menu.open");
    });
  });

  describe("displayKeysFor", () => {
    const TAB_MENU = "paseo.workspace.tab.menu.open";

    // `ctrl`, not `mod`: these keys are derived from the non-mac binding's
    // `combo: "Ctrl+T"`. `formatShortcut` labels both tokens "Ctrl" off mac.
    it("returns the default keys when there is no override", () => {
      expect(displayKeys(TAB_MENU, {}, desktopNonMac)).toEqual([["ctrl", "T"]]);
    });

    it("returns null when the user unassigned the shortcut", () => {
      expect(
        displayKeys(TAB_MENU, { [TAB_NEW_BINDING]: UNASSIGNED_COMBO }, desktopNonMac),
      ).toBeNull();
    });

    it("returns the override keys when the shortcut is rebound", () => {
      expect(displayKeys(TAB_MENU, { [TAB_NEW_BINDING]: "Ctrl+Y" }, desktopNonMac)).toEqual([
        ["ctrl", "Y"],
      ]);
    });

    it("falls back to the default keys for an unparseable override", () => {
      // Matching falls back to the default here, so the display has to as well
      // or it would advertise keys that do nothing.
      expect(displayKeys(TAB_MENU, { [TAB_NEW_BINDING]: "Ctrl+Nonsense" }, desktopNonMac)).toEqual([
        ["ctrl", "T"],
      ]);
    });

    it("falls back to the default keys for a non-string stored value", () => {
      const overrides = { [TAB_NEW_BINDING]: 42 } as unknown as ShortcutOverrides;
      expect(displayKeys(TAB_MENU, overrides, desktopNonMac)).toEqual([["ctrl", "T"]]);
    });

    it("returns null for an action with no binding on this platform", () => {
      expect(displayKeys("paseo.message-input.send", {}, desktopNonMac)).toBeNull();
    });
  });

  describe("rows", () => {
    const TAB_MENU = "paseo.workspace.tab.menu.open";

    /** The shipped table with one binding standing in for one authored as `combo: ""`. */
    function withoutDefaultCombo(bindingId: string): EffectiveKeybinding[] {
      const bindings: EffectiveKeybinding[] = [];
      for (const binding of effectiveBindings()) {
        bindings.push(
          binding.id === bindingId
            ? { ...binding, combo: "", defaultCombo: "", parsedChord: [] }
            : binding,
        );
      }
      return bindings;
    }

    it("lists no keys for an unassigned shortcut", () => {
      const sections = sectionsFor(desktopNonMac, { [TAB_NEW_BINDING]: UNASSIGNED_COMBO });

      expect(findRow(sections, TAB_MENU)?.chord).toBeNull();
    });

    it("keeps the row so the shortcut stays rebindable", () => {
      const sections = sectionsFor(desktopNonMac, { [TAB_NEW_BINDING]: UNASSIGNED_COMBO });

      expect(findRow(sections, TAB_MENU)?.binding.id).toBe(TAB_NEW_BINDING);
    });

    it("advertises Cmd+Shift+brackets for tab navigation on macOS desktop", () => {
      const desktopMac = { isMac: true, usesDesktopBindings: true };

      expect(displayKeys("paseo.workspace.tab.previous", {}, desktopMac)).toEqual([
        ["mod", "shift", "["],
      ]);
      expect(displayKeys("paseo.workspace.tab.next", {}, desktopMac)).toEqual([
        ["mod", "shift", "]"],
      ]);
    });

    it("still lists the default keys when nothing is overridden", () => {
      const row = findRow(sectionsFor(desktopNonMac), TAB_MENU);

      expect(row?.chord).toEqual([["ctrl", "T"]]);
      expect(row?.binding.defaultCombo).toBe("Ctrl+T");
    });

    // A binding authored with `combo: ""` has no default. The settings row uses
    // this to hide Reset, which would otherwise be a dead button landing on the
    // same "Not set" state Clear already produced.
    it("reports no default and lists no keys for a binding that ships without a combo", () => {
      const sections = buildShortcutSections({
        bindings: withoutDefaultCombo(TAB_NEW_BINDING),
        platform: desktopNonMac,
        translate,
      });
      const row = findRow(sections, TAB_MENU);

      expect(row?.binding.defaultCombo).toBe("");
      expect(row?.chord).toBeNull();
    });
  });
});

describe("direct new-tab target shortcuts", () => {
  const desktopNonMac = { isMac: false, usesDesktopBindings: true };
  const targetCases = [
    ["a", "KeyA", "paseo.workspace.tab.target.agent"],
    ["b", "KeyB", "paseo.workspace.tab.target.browser"],
    ["g", "KeyG", "paseo.workspace.tab.target.changes"],
    ["e", "KeyE", "paseo.workspace.tab.target.files"],
  ] as const;

  it("leaves bare letters to the open menu", () => {
    const result = resolveShortcut({
      event: { key: "a", code: "KeyA" },
      context: { ...desktopNonMac, focusScope: "other" },
      overrides: {},
    });

    expect(result.match).toBeNull();
  });

  it.each(targetCases)("routes Ctrl+Shift+%s directly to %s", (key, code, action) => {
    const result = resolveShortcut({
      event: { key, code, ctrlKey: true, shiftKey: true },
      context: { ...desktopNonMac, focusScope: "other" },
      overrides: {},
    });
    expect(result.match?.action).toBe(action);
  });

  it.each(targetCases)("routes Cmd+Shift+%s directly to %s", (key, code, action) => {
    const result = resolveShortcut({
      event: { key, code, metaKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: true, focusScope: "other" },
      overrides: {},
    });
    expect(result.match?.action).toBe(action);
  });

  it("uses the existing override map for target matching and display", () => {
    const bindingId = "workspace-tab-target-agent-ctrl-shift-a-non-mac";
    const overrides = { [bindingId]: "Ctrl+Shift+H" };
    const rebound = resolveShortcut({
      event: { key: "h", code: "KeyH", ctrlKey: true, shiftKey: true },
      context: { ...desktopNonMac, focusScope: "other" },
      overrides,
    });
    const original = resolveShortcut({
      event: { key: "a", code: "KeyA", ctrlKey: true, shiftKey: true },
      context: { ...desktopNonMac, focusScope: "other" },
      overrides,
    });

    expect(rebound.match?.action).toBe("paseo.workspace.tab.target.agent");
    expect(original.match).toBeNull();
    expect(displayKeys("paseo.workspace.tab.target.agent", overrides, desktopNonMac)).toEqual([
      ["ctrl", "shift", "H"],
    ]);
  });
});

function bindingWithId(id: string): EffectiveKeybinding {
  const binding = effectiveBindings().find((candidate) => candidate.id === id);
  if (!binding) throw new Error(`no core binding ${id}`);
  return binding;
}

describe("number-group shortcut capture", () => {
  const tabBindingId = "workspace-tab-navigate-index-cmd-alt-digit-mac-desktop";
  const showShortcutsBindingId = "shortcuts-dialog-toggle-question-mark";
  it.each([
    { id: tabBindingId, action: "paseo.workspace.tab.navigate.index" },
    { id: "workspace-navigate-index-cmd-digit-mac", action: "paseo.workspace.navigate.index" },
  ])("captures Ctrl+1 as the entire number group for $action", ({ id, action }) => {
    const combo = normalizeCapturedCombo(bindingWithId(id), "Ctrl+1");
    expect(combo).toBe("Ctrl+Digit");
    const overrides = { [id]: combo };
    for (let index = 1; index <= 9; index++) {
      const result = resolveShortcut({
        event: { key: String(index), code: `Digit${index}`, ctrlKey: true },
        context: { isMac: true, usesDesktopBindings: true, focusScope: "message-input" },
        overrides,
      });
      expect(result.match).toEqual({ action, index });
    }
    expect(displayKeys(action, overrides, { isMac: true, usesDesktopBindings: true })).toEqual([
      ["ctrl", "1-9"],
    ]);
    expect(
      resolveShortcut({
        event: { key: "0", code: "Digit0", ctrlKey: true },
        context: { isMac: true, usesDesktopBindings: true },
        overrides,
      }).match,
    ).toBeNull();
  });
  it("preserves literal numbers for non-index actions and existing nonnumeric combos", () => {
    const tabBinding = bindingWithId(tabBindingId);
    expect(normalizeCapturedCombo(bindingWithId(showShortcutsBindingId), "Ctrl+1")).toBe("Ctrl+1");
    expect(normalizeCapturedCombo(tabBinding, "Ctrl+K")).toBe("Ctrl+K");
    expect(normalizeCapturedCombo(tabBinding, "Ctrl+0")).toBe("Ctrl+0");
    expect(normalizeCapturedCombo(tabBinding, "Ctrl+9")).toBe("Ctrl+Digit");
  });
});

describe("shortcut capture completion", () => {
  const indexBindings = effectiveBindings().filter((binding) =>
    binding.defaultCombo.endsWith("Digit"),
  );
  it("covers both index actions", () => {
    expect(new Set(indexBindings.map((binding) => binding.actionId))).toEqual(
      new Set(["paseo.workspace.navigate.index", "paseo.workspace.tab.navigate.index"]),
    );
  });
  it.each(indexBindings)("requires a final 1–9 number for $id", (binding) => {
    for (const combos of [[], ["Ctrl+K"], ["Ctrl+0"], ["Ctrl+Digit", "Ctrl+K"]]) {
      expect(isCaptureComplete(binding, combos)).toBe(false);
    }
    for (let index = 1; index <= 9; index++) {
      const combo = normalizeCapturedCombo(binding, `Ctrl+${index}`);
      expect(isCaptureComplete(binding, [combo])).toBe(true);
      expect(isCaptureComplete(binding, ["Ctrl+K", combo])).toBe(true);
    }
  });
  it("keeps ordinary shortcuts available without a number", () => {
    const showShortcuts = bindingWithId("shortcuts-dialog-toggle-question-mark");
    expect(isCaptureComplete(showShortcuts, [])).toBe(false);
    expect(isCaptureComplete(showShortcuts, ["Ctrl+K"])).toBe(true);
    expect(isCaptureComplete(showShortcuts, ["Ctrl+0"])).toBe(true);
  });
});

describe("fast workspace switcher shortcuts", () => {
  it.each([
    { name: "macOS desktop", context: { isMac: true, usesDesktopBindings: true } },
    { name: "non-mac desktop", context: { isMac: false, usesDesktopBindings: true } },
  ])("matches Ctrl+Tab and Ctrl+Shift+Tab across terminal focus on $name", ({ context }) => {
    for (const focusScope of ["other", "terminal", "message-input", "browser"] as const) {
      expectShortcutResolution({
        event: { key: "Tab", code: "Tab", ctrlKey: true },
        context: { ...context, focusScope },
        action: "paseo.workspace.switcher.next",
      });
      expectShortcutResolution({
        event: { key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true },
        context: { ...context, focusScope },
        action: "paseo.workspace.switcher.previous",
      });
    }
    expectNoShortcutResolution({
      event: { key: "Tab", code: "Tab", metaKey: true },
      context,
    });
    expectNoShortcutResolution({
      event: { key: "Tab", code: "Tab", altKey: true },
      context,
    });
  });

  it.each([
    { name: "macOS web", context: { isMac: true, usesDesktopBindings: false } },
    { name: "non-mac web", context: { isMac: false, usesDesktopBindings: false } },
  ])("matches Alt+Backquote and Alt+Shift+Backquote on $name", ({ context }) => {
    expectShortcutResolution({
      event: { key: "`", code: "Backquote", altKey: true },
      context: { ...context, focusScope: "terminal" },
      action: "paseo.workspace.switcher.next",
    });
    expectShortcutResolution({
      event: { key: "~", code: "Backquote", altKey: true, shiftKey: true },
      context: { ...context, focusScope: "other" },
      action: "paseo.workspace.switcher.previous",
    });
  });

  it("derives the release-to-commit modifier dynamically from active bindings", () => {
    const macDesktop = { isMac: true, usesDesktopBindings: true };
    expect(
      getWorkspaceSwitcherReleaseModifier({
        delta: 1,
        platform: macDesktop,
        bindings: effectiveBindings(),
      }),
    ).toBe("Control");
    expect(
      getWorkspaceSwitcherReleaseModifier({
        delta: -1,
        platform: { isMac: false, usesDesktopBindings: false },
        bindings: effectiveBindings(),
      }),
    ).toBe("Alt");
    expect(
      getWorkspaceSwitcherReleaseModifier({
        delta: 1,
        platform: macDesktop,
        bindings: effectiveBindings({ "workspace-switcher-next-ctrl-tab-desktop": "Cmd+J" }),
      }),
    ).toBe("Meta");
    expect(
      getWorkspaceSwitcherReleaseModifier({
        delta: 1,
        platform: { isMac: false, usesDesktopBindings: true },
        bindings: effectiveBindings({ "workspace-switcher-next-ctrl-tab-desktop": "F8" }),
      }),
    ).toBeNull();
  });

  it("derives the cycle keycap label from the active binding for desktop, web, and rebinds", () => {
    expect(
      getWorkspaceSwitcherCycleKey({
        platform: { isMac: true, usesDesktopBindings: true },
        bindings: effectiveBindings(),
      }),
    ).toBe("Tab");
    expect(
      getWorkspaceSwitcherCycleKey({
        platform: { isMac: false, usesDesktopBindings: false },
        bindings: effectiveBindings(),
      }),
    ).toBe("`");
    expect(
      getWorkspaceSwitcherCycleKey({
        platform: { isMac: true, usesDesktopBindings: true },
        bindings: effectiveBindings({ "workspace-switcher-next-ctrl-tab-desktop": "Cmd+J" }),
      }),
    ).toBe("J");
  });
});

describe("shipped bindings collisions", () => {
  it("never share a key press with another shipped binding, so Settings warns only about the user's choices", () => {
    const { keybindings } = createRecordingCoreRegistries({});
    for (const mac of [true, false]) {
      for (const desktop of [true, false]) {
        const conflicts = keybindings.getConflicts({ mac, desktop }).map((conflict) => {
          return `${conflict.binding.id} ~ ${conflict.conflictingBinding.id}`;
        });
        expect(conflicts, `mac=${mac} desktop=${desktop}`).toEqual([]);
      }
    }
    keybindings.dispose();
  });
});

describe("tab recovery and terminal shortcuts", () => {
  it("routes Cmd+Shift+T (Mac desktop), Ctrl+Shift+T (non-Mac desktop), and Alt+Shift+T (Web) to Reopen closed tab", () => {
    expectShortcutResolution({
      event: { key: "T", code: "KeyT", metaKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: true, focusScope: "other" },
      action: "paseo.workspace.tab.reopen-closed",
    });
    expectShortcutResolution({
      event: { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true },
      context: { isMac: false, usesDesktopBindings: true, focusScope: "other" },
      action: "paseo.workspace.tab.reopen-closed",
    });
    expectNoShortcutResolution({
      event: { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true },
      context: { isMac: false, usesDesktopBindings: true, focusScope: "terminal" },
    });
    expectShortcutResolution({
      event: { key: "T", code: "KeyT", altKey: true, shiftKey: true },
      context: { isMac: true, usesDesktopBindings: false, focusScope: "other" },
      action: "paseo.workspace.tab.reopen-closed",
    });
    expectShortcutResolution({
      event: { key: "T", code: "KeyT", altKey: true, shiftKey: true },
      context: { isMac: false, usesDesktopBindings: false, focusScope: "other" },
      action: "paseo.workspace.tab.reopen-closed",
    });
  });

  it("uses Cmd+J (Mac) and Ctrl+J (non-Mac, outside terminals) as the primary advertised New terminal shortcut", () => {
    for (const context of [
      { isMac: true, usesDesktopBindings: true, focusScope: "other" as const },
      { isMac: true, usesDesktopBindings: true, focusScope: "terminal" as const },
      { isMac: true, usesDesktopBindings: false, focusScope: "other" as const },
    ]) {
      expectShortcutResolution({
        event: { key: "j", code: "KeyJ", metaKey: true },
        context,
        action: "paseo.workspace.terminal.new",
      });
    }
    for (const context of [
      { isMac: false, usesDesktopBindings: true, focusScope: "other" as const },
      { isMac: false, usesDesktopBindings: false, focusScope: "other" as const },
    ]) {
      expectShortcutResolution({
        event: { key: "j", code: "KeyJ", ctrlKey: true },
        context,
        action: "paseo.workspace.terminal.new",
      });
    }
    expectNoShortcutResolution({
      event: { key: "j", code: "KeyJ", ctrlKey: true },
      context: { isMac: false, usesDesktopBindings: true, focusScope: "terminal" },
    });
    expectNoShortcutResolution({
      event: { key: "j", code: "KeyJ", ctrlKey: true },
      context: { isMac: true, usesDesktopBindings: true, focusScope: "terminal" },
    });

    const macDesktop = { isMac: true, usesDesktopBindings: true };
    const nonMacDesktop = { isMac: false, usesDesktopBindings: true };
    expect(displayKeys("paseo.workspace.terminal.new", {}, macDesktop)).toEqual([["mod", "J"]]);
    expect(displayKeys("paseo.workspace.terminal.new", {}, nonMacDesktop)).toEqual([["ctrl", "J"]]);

    for (const [platform, expectedChord] of [
      [macDesktop, [["mod", "J"]]],
      [nonMacDesktop, [["ctrl", "J"]]],
    ] as const) {
      const terminalRows = sectionsFor(platform)
        .flatMap((section) => section.rows)
        .filter((row) => row.binding.actionId === "paseo.workspace.terminal.new");
      expect(terminalRows).toHaveLength(1);
      expect(terminalRows[0]?.chord).toEqual(expectedChord);
    }
  });

  it("keeps Ctrl+Shift+Backquote and Ctrl+Backquote as silent New terminal aliases across Mac, non-Mac, and Web", () => {
    for (const context of [
      { isMac: true, usesDesktopBindings: true, focusScope: "other" as const },
      { isMac: true, usesDesktopBindings: true, focusScope: "terminal" as const },
      { isMac: false, usesDesktopBindings: true, focusScope: "other" as const },
      { isMac: false, usesDesktopBindings: true, focusScope: "terminal" as const },
      { isMac: true, usesDesktopBindings: false, focusScope: "other" as const },
      { isMac: false, usesDesktopBindings: false, focusScope: "other" as const },
    ]) {
      expectShortcutResolution({
        event: { key: "~", code: "Backquote", ctrlKey: true, shiftKey: true },
        context,
        action: "paseo.workspace.terminal.new",
      });
      expectShortcutResolution({
        event: { key: "`", code: "Backquote", ctrlKey: true },
        context,
        action: "paseo.workspace.terminal.new",
      });
    }
  });

  it("keeps Cmd+E and Ctrl+E toggling the right sidebar after removing the redundant Ctrl+Backquote binding", () => {
    expectShortcutResolution({
      event: { key: "e", code: "KeyE", metaKey: true },
      context: { isMac: true, usesDesktopBindings: true, focusScope: "other" },
      action: "paseo.sidebar.toggle.right",
    });
    expectShortcutResolution({
      event: { key: "e", code: "KeyE", ctrlKey: true },
      context: { isMac: false, usesDesktopBindings: true, focusScope: "other" },
      action: "paseo.sidebar.toggle.right",
    });
    const rows = sectionsFor({ isMac: false, usesDesktopBindings: true })
      .flatMap((section) => section.rows)
      .filter((row) => row.binding.actionId === "paseo.sidebar.toggle.right");
    expect(rows.map((row) => row.binding.id)).toEqual(["sidebar-toggle-right-ctrl-e-non-mac"]);
  });

  it("lets users override another action onto Ctrl+Backquote or Ctrl+Shift+Backquote with no conflict", () => {
    const core = createRecordingCoreRegistries({
      "command-center-toggle-ctrl-k-non-mac": "Ctrl+`",
      "theme-cycle-ctrl-alt-t-non-mac": "Ctrl+Shift+`",
    });
    expect(core.keybindings.getConflicts({ mac: false, desktop: true })).toEqual([]);
    expect(
      core.keybindings.checkCapture("command-center-toggle-ctrl-k-non-mac", "Ctrl+`", {
        mac: false,
        desktop: true,
      }),
    ).toEqual({ canFire: true, conflicts: [] });
    expect(
      core.keybindings.checkCapture("theme-cycle-ctrl-alt-t-non-mac", "Ctrl+Shift+`", {
        mac: false,
        desktop: true,
      }),
    ).toEqual({ canFire: true, conflicts: [] });

    const nonMacOther = {
      isMac: false,
      usesDesktopBindings: true,
      focusScope: "other" as const,
      commandCenterOpen: false,
    };
    expect(
      core.keybindings.dispatchKeyDown(
        keyboardInput({ key: "`", code: "Backquote", ctrlKey: true }),
        nonMacOther,
      ).binding?.actionId,
    ).toBe("paseo.command-center.toggle");
    expect(
      core.keybindings.dispatchKeyDown(
        keyboardInput({ key: "~", code: "Backquote", ctrlKey: true, shiftKey: true }),
        nonMacOther,
      ).binding?.actionId,
    ).toBe("paseo.theme.cycle");
    core.keybindings.dispose();
  });

  it("preserves custom user overrides and suppresses silent aliases per platform when New terminal is rebound or unassigned", () => {
    const macOverrides = { "workspace-terminal-new-cmd-shift-t-mac": "Cmd+Alt+Y" };
    const nonMacOverrides = { "workspace-terminal-new-ctrl-shift-t-non-mac": "Ctrl+Alt+Y" };

    expect(
      resolveShortcut({
        event: { key: "y", code: "KeyY", metaKey: true, altKey: true },
        context: { isMac: true, usesDesktopBindings: true },
        overrides: macOverrides,
      }).match?.action,
    ).toBe("paseo.workspace.terminal.new");
    expect(
      resolveShortcut({
        event: { key: "y", code: "KeyY", ctrlKey: true, altKey: true },
        context: { isMac: false, usesDesktopBindings: true, focusScope: "terminal" },
        overrides: nonMacOverrides,
      }).match?.action,
    ).toBe("paseo.workspace.terminal.new");
    // Unrelated saved overrides keep their terminal exclusion so shells retain Ctrl+R.
    expect(
      resolveShortcut({
        event: { key: "r", code: "KeyR", ctrlKey: true },
        context: { isMac: false, usesDesktopBindings: true, focusScope: "terminal" },
        overrides: { "agent-new-ctrl-shift-o-non-mac": "Ctrl+R" },
      }).match,
    ).toBeNull();
    expect(
      resolveShortcut({
        event: { key: "y", code: "KeyY", ctrlKey: true, altKey: true },
        context: { isMac: false, usesDesktopBindings: true },
        overrides: nonMacOverrides,
      }).match?.action,
    ).toBe("paseo.workspace.terminal.new");

    for (const event of [
      { key: "~", code: "Backquote", ctrlKey: true, shiftKey: true },
      { key: "`", code: "Backquote", ctrlKey: true },
    ]) {
      expect(
        resolveShortcut({
          event,
          context: { isMac: true, usesDesktopBindings: true },
          overrides: macOverrides,
        }).match,
      ).toBeNull();
      // Overriding Mac leaves non-Mac aliases intact.
      expect(
        resolveShortcut({
          event,
          context: { isMac: false, usesDesktopBindings: true },
          overrides: macOverrides,
        }).match?.action,
      ).toBe("paseo.workspace.terminal.new");
      expect(
        resolveShortcut({
          event,
          context: { isMac: false, usesDesktopBindings: true },
          overrides: nonMacOverrides,
        }).match,
      ).toBeNull();
      expect(
        resolveShortcut({
          event,
          context: { isMac: false, usesDesktopBindings: true },
          overrides: { "workspace-terminal-new-ctrl-shift-t-non-mac": UNASSIGNED_COMBO },
        }).match,
      ).toBeNull();
    }
  });

  it("places Reopen closed tab in the tabs-panes Settings section right after Close current tab", () => {
    const sections = sectionsFor({ isMac: true, usesDesktopBindings: true });
    const tabsSection = sections.find((section) => section.id === "tabs-panes");
    expect(tabsSection).toBeDefined();
    const rowIds = tabsSection!.rows.map((row) => row.id);
    const closeIndex = rowIds.indexOf("paseo.workspace.tab.close-current");
    const reopenIndex = rowIds.indexOf("paseo.workspace.tab.reopen-closed");
    expect(closeIndex).toBeGreaterThanOrEqual(0);
    expect(reopenIndex).toBe(closeIndex + 1);
    const reopenRow = findRow(sections, "paseo.workspace.tab.reopen-closed");
    expect(reopenRow?.label).toBe("t:settings.shortcuts.help.reopenClosedTab");
    expect(reopenRow?.chord).toEqual([["mod", "shift", "T"]]);
  });
});

describe("git actions", () => {
  const platform: DisplayPlatform = { isMac: true, usesDesktopBindings: true };

  it("registers each one with a Git shortcut row that ships unassigned", () => {
    const core = createRecordingCoreRegistries();
    const registered = new Map(core.actions.listActions().map((action) => [action.id, action]));
    const git = sectionsFor(platform).find((section) => section.id === "git");

    expect(GIT_COMMANDS.filter(({ id }) => registered.get(id)?.context !== "workspace")).toEqual(
      [],
    );
    expect(git?.rows.map((row) => row.id)).toEqual(GIT_COMMANDS.map(({ id }) => id));
    expect(git?.rows.filter((row) => row.chord !== null)).toEqual([]);
    core.keybindings.dispose();
  });

  it("runs a Git action from the keys the user gives it", () => {
    const keys = createKeys({ "git-fetch": "Ctrl+Shift+Y" });

    const pressed = keys.press(
      { key: "Y", code: "KeyY", ctrlKey: true, shiftKey: true },
      { isMac: false },
    );

    expect(pressed.match?.action).toBe("paseo.git.fetch");
    keys.dispose();
  });
});
