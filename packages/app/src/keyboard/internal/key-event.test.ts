import { describe, expect, it } from "vitest";
import { parseShortcutString } from "../shortcut-string";
import { matchesCombo, parseBindingChord, type KeyboardShortcutInput } from "./key-event";

function keyInput(overrides: Partial<KeyboardShortcutInput> = {}): KeyboardShortcutInput {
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

describe("parseBindingChord", () => {
  it("yields an empty chord for a binding that ships without a default combo", () => {
    expect(parseBindingChord("")).toEqual([]);
  });

  it("parses a normal combo into one step", () => {
    expect(parseBindingChord("Ctrl+T")).toHaveLength(1);
  });

  it("parses a chord into one step per combo", () => {
    expect(parseBindingChord("Ctrl+W S")).toHaveLength(2);
  });

  it("still throws on an unparseable combo", () => {
    expect(() => parseBindingChord("Ctrl+Nonsense")).toThrow();
  });
});

describe("matchesCombo", () => {
  it("matches both main Enter and numpad Enter for an Enter binding", () => {
    const enterCombo = parseShortcutString("Enter");
    expect(matchesCombo(enterCombo, keyInput({ key: "Enter", code: "Enter" }), false)).toBe(true);
    expect(matchesCombo(enterCombo, keyInput({ key: "Enter", code: "NumpadEnter" }), false)).toBe(
      true,
    );
    expect(matchesCombo(enterCombo, keyInput({ key: "Enter", code: "NumpadEnter" }), true)).toBe(
      true,
    );
  });

  it("matches Enter with uppercase combo.key and still falls back to code", () => {
    const upperCombo = { code: "Enter", key: "Enter", codeFallback: true };
    expect(matchesCombo(upperCombo, keyInput({ key: "Enter", code: "NumpadEnter" }), false)).toBe(
      true,
    );
    expect(matchesCombo(upperCombo, keyInput({ key: "", code: "Enter" }), false)).toBe(true);
    expect(matchesCombo(upperCombo, keyInput({ key: "Escape", code: "Escape" }), false)).toBe(
      false,
    );
  });
});
