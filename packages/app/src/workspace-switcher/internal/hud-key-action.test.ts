import { describe, expect, it } from "vitest";
import { createCoreRegistries } from "@/core-actions";
import {
  createChordMatcher,
  type ChordMatcher,
  type EffectiveKeybinding,
  type KeyboardShortcutInput,
} from "@/keyboard";
import type { ShortcutOverrides } from "@/keyboard/shortcut-override-store";
import { resolveSwitcherHudKeyAction } from "./hud-key-action";

function buildEffectiveBindings(overrides: ShortcutOverrides): readonly EffectiveKeybinding[] {
  const { keybindings } = createCoreRegistries();
  keybindings.setOverrides(overrides);
  return keybindings.getBindings();
}

function resolve(input: {
  event: KeyboardShortcutInput;
  bindings: readonly EffectiveKeybinding[];
  isMac: boolean;
  usesDesktopBindings: boolean;
  chord?: ChordMatcher;
}) {
  return resolveSwitcherHudKeyAction({
    event: input.event,
    bindings: input.bindings,
    platform: { isMac: input.isMac, usesDesktopBindings: input.usesDesktopBindings },
    chord: input.chord ?? createChordMatcher(),
  });
}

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
      resolve({
        event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: 1 });

    expect(
      resolve({
        event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true, shiftKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: -1 });

    // Unmodified Enter still commits the highlighted workspace.
    expect(
      resolve({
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
    const chord = createChordMatcher();

    // First step of Ctrl+Enter Ctrl+J must hold the chord instead of committing Enter.
    const step1 = resolve({
      event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chord,
    });
    expect(step1.kind).toBe("chord-pending");

    // Second step finishes the chord and steps forward.
    const step2 = resolve({
      event: keyEvent({ key: "j", code: "KeyJ", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chord,
    });
    expect(step2).toMatchObject({ kind: "step", delta: 1 });

    // Multi-step chord ending in Ctrl+Enter must also step instead of committing.
    const revStep1 = resolve({
      event: keyEvent({ key: "k", code: "KeyK", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chord,
    });
    expect(revStep1.kind).toBe("chord-pending");

    const revStep2 = resolve({
      event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chord,
    });
    expect(revStep2).toMatchObject({ kind: "step", delta: -1 });

    // Escape mid-chord clears the pending chord and cancels.
    const cancelled = resolve({
      event: keyEvent({ key: "Escape", code: "Escape" }),
      bindings,
      isMac: false,
      usesDesktopBindings: true,
      chord,
    });
    expect(cancelled.kind).toBe("cancel");
    // The pending Ctrl+K is gone: Ctrl+Enter starts the other chord instead of finishing it.
    expect(
      resolve({
        event: keyEvent({ key: "Enter", code: "Enter", ctrlKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
        chord,
      }),
    ).toMatchObject({ kind: "chord-pending" });
  });

  it("steps instead of jumping when workspace.switcher.cycle is rebound to Ctrl+1", () => {
    const bindings = buildEffectiveBindings({
      "workspace-switcher-next-ctrl-tab-desktop": "Ctrl+1",
    });

    expect(
      resolve({
        event: keyEvent({ key: "1", code: "Digit1", ctrlKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: 1 });

    expect(
      resolve({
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
      resolve({
        event: keyEvent({ key: "Escape", code: "Escape", ctrlKey: true }),
        bindings,
        isMac: true,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "cancel" });

    expect(
      resolve({
        event: keyEvent({ key: "`", code: "Backquote", altKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: false,
      }),
    ).toMatchObject({ kind: "step", delta: 1 });

    expect(
      resolve({
        event: keyEvent({ key: "Tab", code: "Tab", shiftKey: true }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: -1 });

    expect(
      resolve({
        event: keyEvent({ key: "ArrowDown", code: "ArrowDown" }),
        bindings,
        isMac: false,
        usesDesktopBindings: true,
      }),
    ).toMatchObject({ kind: "step", delta: 1 });
  });
});
