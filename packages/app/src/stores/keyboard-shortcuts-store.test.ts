import { beforeEach, describe, expect, it } from "vitest";
import { useKeyboardShortcutsStore } from "./keyboard-shortcuts-store";

beforeEach(() => {
  useKeyboardShortcutsStore.setState({
    commandCenterOpen: false,
    commandCenterTab: "all",
    commandCenterSublist: null,
    shortcutsDialogOpen: false,
    capturingShortcut: false,
    altDown: false,
    cmdOrCtrlDown: false,
    sidebarShortcutWorkspaceTargets: [],
  });
});

describe("keyboard-shortcuts-store", () => {
  it("toggles command center open state", () => {
    expect(useKeyboardShortcutsStore.getState().commandCenterOpen).toBe(false);
    useKeyboardShortcutsStore.getState().setCommandCenterOpen(true);
    expect(useKeyboardShortcutsStore.getState().commandCenterOpen).toBe(true);
  });

  it("opens the command center directly into a sub-list and clears it when closed", () => {
    useKeyboardShortcutsStore.getState().setCommandCenterOpen(true, { sublistId: "files" });
    expect(useKeyboardShortcutsStore.getState()).toMatchObject({
      commandCenterOpen: true,
      commandCenterTab: "all",
      commandCenterSublist: { id: "files", openedDirectly: true },
    });

    useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
    expect(useKeyboardShortcutsStore.getState()).toMatchObject({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });

    useKeyboardShortcutsStore.getState().setCommandCenterOpen(true);
    expect(useKeyboardShortcutsStore.getState()).toMatchObject({
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
  });

  it("opens the command center directly into a requested tab and resets to All when closed", () => {
    useKeyboardShortcutsStore.getState().setCommandCenterOpen(true, { tab: "archived" });
    expect(useKeyboardShortcutsStore.getState()).toMatchObject({
      commandCenterOpen: true,
      commandCenterTab: "archived",
      commandCenterSublist: null,
    });

    useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
    expect(useKeyboardShortcutsStore.getState()).toMatchObject({
      commandCenterOpen: false,
      commandCenterTab: "all",
      commandCenterSublist: null,
    });
  });

  it("toggles shortcut capture state", () => {
    expect(useKeyboardShortcutsStore.getState().capturingShortcut).toBe(false);
    useKeyboardShortcutsStore.getState().setCapturingShortcut(true);
    expect(useKeyboardShortcutsStore.getState().capturingShortcut).toBe(true);
  });
});
