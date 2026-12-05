import { describe, expect, it } from "vitest";
import { buildEffectiveBindings, type KeyboardShortcutInput } from "@/keyboard/keyboard-shortcuts";
import { resolveSwitcherHudKeyAction } from "./hud-key-action";

function keyEvent(overrides: Partial<KeyboardShortcutInput>): KeyboardShortcutInput {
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

describe("resolveSwitcherHudKeyAction", () => {
  it("steps instead of committing when workspace.switcher.cycle is rebound to Ctrl+Enter", () => {
    const bindings = buildEffectiveBindings({
      "workspace-switcher-next-ctrl-tab-desktop": "Ctrl+Enter",
      "workspace-switcher-prev-ctrl-shift-tab-desktop": "Ctrl+Shift+Enter",
    });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "step", delta: 1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "step", delta: -1 });

    // Unmodified Enter still commits the highlighted workspace.
    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Enter", code: "Enter" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "commit-selected" });
  });

  it("steps instead of jumping when workspace.switcher.cycle is rebound to Ctrl+1", () => {
    const bindings = buildEffectiveBindings({
      "workspace-switcher-next-ctrl-tab-desktop": "Ctrl+1",
    });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "1", code: "Digit1", ctrlKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "step", delta: 1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "2", code: "Digit2" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "commit-index", index: 1 });
  });

  it("handles built-in Escape, arrows, Tab, and Web Alt+Backquote bindings", () => {
    const bindings = buildEffectiveBindings({});

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Escape", code: "Escape", ctrlKey: true }),
        bindings,
        isMac: true,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "cancel" });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "`", code: "Backquote", altKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: false,
      }),
    ).toEqual({ kind: "step", delta: 1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Tab", code: "Tab", shiftKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "step", delta: -1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "ArrowDown", code: "ArrowDown" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toEqual({ kind: "step", delta: 1 });
  });
});
