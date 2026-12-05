import { describe, expect, it } from "vitest";
import { buildEffectiveBindings, type KeyboardShortcutInput } from "@/keyboard/keyboard-shortcuts";
import { createEmptySwitcherChordState, resolveSwitcherHudKeyAction } from "./hud-key-action";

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
    ).toMatchObject({ kind: "step", delta: 1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: -1 });

    // Unmodified Enter still commits the highlighted workspace.
    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Enter", code: "Enter" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "commit-selected" });
  });

  it("completes multi-step chords whose steps collide with built-in picker keys without committing early", () => {
    const bindings = buildEffectiveBindings({
      "workspace-switcher-next-ctrl-tab-desktop": "Ctrl+Enter Ctrl+J",
      "workspace-switcher-prev-ctrl-shift-tab-desktop": "Ctrl+K Ctrl+Enter",
    });

    // First step of Ctrl+Enter Ctrl+J must hold the chord instead of committing Enter.
    const step1 = resolveSwitcherHudKeyAction({
      event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chordState: createEmptySwitcherChordState(),
    });
    expect(step1.kind).toBe("chord-pending");
    expect(step1.nextChordState.step).toBe(1);

    // Second step finishes the chord and steps forward.
    const step2 = resolveSwitcherHudKeyAction({
      event: keyEvent({ key: "j", code: "KeyJ", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chordState: step1.nextChordState,
    });
    expect(step2).toMatchObject({ kind: "step", delta: 1 });
    expect(step2.nextChordState.step).toBe(0);

    // Multi-step chord ending in Ctrl+Enter must also step instead of committing.
    const revStep1 = resolveSwitcherHudKeyAction({
      event: keyEvent({ key: "k", code: "KeyK", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chordState: createEmptySwitcherChordState(),
    });
    expect(revStep1.kind).toBe("chord-pending");

    const revStep2 = resolveSwitcherHudKeyAction({
      event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chordState: revStep1.nextChordState,
    });
    expect(revStep2).toMatchObject({ kind: "step", delta: -1 });
    expect(revStep2.nextChordState.step).toBe(0);

    // Escape mid-chord clears the pending chord and cancels.
    const cancelled = resolveSwitcherHudKeyAction({
      event: keyEvent({ key: "Escape", code: "Escape" }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chordState: revStep1.nextChordState,
    });
    expect(cancelled.kind).toBe("cancel");
    expect(cancelled.nextChordState.step).toBe(0);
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
    ).toMatchObject({ kind: "step", delta: 1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "2", code: "Digit2" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "commit-index", index: 1 });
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
    ).toMatchObject({ kind: "cancel" });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "`", code: "Backquote", altKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: false,
      }),
    ).toMatchObject({ kind: "step", delta: 1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "Tab", code: "Tab", shiftKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: -1 });

    expect(
      resolveSwitcherHudKeyAction({
        event: keyEvent({ key: "ArrowDown", code: "ArrowDown" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: 1 });
  });
});
