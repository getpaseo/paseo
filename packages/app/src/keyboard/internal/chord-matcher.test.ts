import { afterEach, describe, expect, it, vi } from "vitest";
import { createActionRegistry, createActionScopeStore } from "@/actions";
import { createChordMatcher } from "./chord-matcher";
import type { KeyboardShortcutInput } from "./key-event";
import { createKeybindingRegistry, type EffectiveKeybinding } from "./keybinding-registry";

function bindings(
  entries: ReadonlyArray<{ id: string; combo: string }>,
  overrides: Record<string, string> = {},
): readonly EffectiveKeybinding[] {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  const registry = createKeybindingRegistry({ actions, scopes });
  registry.registerBindings(
    entries.map((entry) => ({ id: entry.id, actionId: `test/${entry.id}`, combo: entry.combo })),
  );
  registry.setOverrides(overrides);
  return registry.getBindings();
}

function key(input: Partial<KeyboardShortcutInput> & { key: string; code: string }) {
  return {
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    ...input,
  };
}

const CTRL_TAB = key({ key: "Tab", code: "Tab", ctrlKey: true });
const CTRL_W = key({ key: "w", code: "KeyW", ctrlKey: true });
const KEY_S = key({ key: "s", code: "KeyS" });
const KEY_X = key({ key: "x", code: "KeyX" });
const CONTROL = key({ key: "Control", code: "ControlLeft", ctrlKey: true });

afterEach(() => {
  vi.useRealTimers();
});

describe("createChordMatcher", () => {
  it("matches a single-step binding on its key", () => {
    const chord = createChordMatcher();
    const table = bindings([{ id: "next", combo: "Ctrl+Tab" }]);

    expect(chord.keyDown(CTRL_TAB, table, false)).toEqual({
      kind: "matched",
      binding: table[0],
    });
  });

  it("matches a user-set binding ahead of an earlier default on the same keys", () => {
    const chord = createChordMatcher();
    const table = bindings(
      [
        { id: "next", combo: "Ctrl+Tab" },
        { id: "previous", combo: "Ctrl+Shift+Tab" },
      ],
      { previous: "Ctrl+Tab" },
    );

    expect(chord.keyDown(CTRL_TAB, table, false)).toEqual({
      kind: "matched",
      binding: table[1],
    });
  });

  it("matches a chord across two presses", () => {
    const chord = createChordMatcher();
    const table = bindings([{ id: "split", combo: "Ctrl+W S" }]);

    expect(chord.keyDown(CTRL_W, table, false)).toEqual({ kind: "pending" });
    expect(chord.keyDown(KEY_S, table, false)).toEqual({ kind: "matched", binding: table[0] });
  });

  it("starts a chord on keys a single-step binding takes only when the chord ranks first", () => {
    const chordFirst = createChordMatcher();
    const splitFirst = bindings([
      { id: "split", combo: "Ctrl+W S" },
      { id: "close", combo: "Ctrl+W" },
    ]);
    expect(chordFirst.keyDown(CTRL_W, splitFirst, false)).toEqual({ kind: "pending" });
    expect(chordFirst.keyDown(KEY_S, splitFirst, false)).toEqual({
      kind: "matched",
      binding: splitFirst.find((binding) => binding.id === "split"),
    });

    const singleFirst = createChordMatcher();
    const closeFirst = bindings([
      { id: "close", combo: "Ctrl+W" },
      { id: "split", combo: "Ctrl+W S" },
    ]);
    expect(singleFirst.keyDown(CTRL_W, closeFirst, false)).toEqual({
      kind: "matched",
      binding: closeFirst.find((binding) => binding.id === "close"),
    });

    const userSet = createChordMatcher();
    const splitSet = bindings(
      [
        { id: "close", combo: "Ctrl+W" },
        { id: "split", combo: "Ctrl+Shift+W S" },
      ],
      { split: "Ctrl+W S" },
    );
    expect(userSet.keyDown(CTRL_W, splitSet, false)).toEqual({ kind: "pending" });
  });

  it("keeps a chord pending while a modifier goes down between steps", () => {
    const chord = createChordMatcher();
    const table = bindings([{ id: "split", combo: "Ctrl+W S" }]);

    chord.keyDown(CTRL_W, table, false);

    expect(chord.keyDown(CONTROL, table, false)).toEqual({ kind: "pending" });
    expect(chord.keyDown(KEY_S, table, false)).toEqual({ kind: "matched", binding: table[0] });
  });

  it("ignores a lone modifier when no chord is pending", () => {
    const chord = createChordMatcher();
    const table = bindings([{ id: "split", combo: "Ctrl+W S" }]);

    expect(chord.keyDown(CONTROL, table, false)).toEqual({ kind: "none" });
  });

  it("drops the chord on a second key that continues nothing", () => {
    const chord = createChordMatcher();
    const table = bindings([{ id: "split", combo: "Ctrl+W S" }]);

    chord.keyDown(CTRL_W, table, false);

    expect(chord.keyDown(KEY_X, table, false)).toEqual({ kind: "none" });
    expect(chord.keyDown(KEY_S, table, false)).toEqual({ kind: "none" });
  });

  it("drops a pending chord once the timeout passes", () => {
    vi.useFakeTimers();
    const chord = createChordMatcher({ timeoutMs: 100 });
    const table = bindings([{ id: "split", combo: "Ctrl+W S" }]);

    chord.keyDown(CTRL_W, table, false);
    vi.advanceTimersByTime(100);

    expect(chord.keyDown(KEY_S, table, false)).toEqual({ kind: "none" });
  });

  it("drops a pending chord on reset", () => {
    const chord = createChordMatcher();
    const table = bindings([{ id: "split", combo: "Ctrl+W S" }]);

    chord.keyDown(CTRL_W, table, false);
    chord.reset();

    expect(chord.keyDown(KEY_S, table, false)).toEqual({ kind: "none" });
  });
});
