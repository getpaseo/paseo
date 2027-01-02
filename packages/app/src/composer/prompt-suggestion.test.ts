import { describe, expect, test, vi } from "vitest";
import type { ComposerKeyPressEvent } from "@/composer/input/input";
import {
  resolveActivePromptSuggestion,
  resolvePromptSuggestionKeyAction,
} from "@/composer/prompt-suggestion";

function keyEvent(
  key: string,
  options: { text?: string; hasModifier?: boolean } = {},
): ComposerKeyPressEvent {
  const text = options.text ?? "";
  return {
    key,
    hasModifier: options.hasModifier ?? false,
    preventDefault: vi.fn(),
    input: { text, selection: { start: text.length, end: text.length } },
  };
}

describe("resolveActivePromptSuggestion", () => {
  test("returns trimmed suggestion when idle in chat mode", () => {
    expect(
      resolveActivePromptSuggestion({
        inputMode: "chat",
        placeholderOverride: undefined,
        isAgentRunning: false,
        readOnly: false,
        suggestion: "  Run the unit tests  ",
        dismissedSuggestion: null,
      }),
    ).toBe("Run the unit tests");
  });

  test("hides suggestion while running, in terminal mode, read-only, overridden, or dismissed", () => {
    const base = {
      inputMode: "chat" as const,
      placeholderOverride: undefined,
      isAgentRunning: false,
      readOnly: false,
      suggestion: "Run the unit tests",
      dismissedSuggestion: null,
    };

    expect(resolveActivePromptSuggestion({ ...base, isAgentRunning: true })).toBeNull();
    expect(resolveActivePromptSuggestion({ ...base, inputMode: "terminal" })).toBeNull();
    expect(resolveActivePromptSuggestion({ ...base, readOnly: true })).toBeNull();
    expect(resolveActivePromptSuggestion({ ...base, placeholderOverride: "Custom" })).toBeNull();
    expect(
      resolveActivePromptSuggestion({ ...base, dismissedSuggestion: "Run the unit tests" }),
    ).toBeNull();
    expect(resolveActivePromptSuggestion({ ...base, suggestion: "   " })).toBeNull();
  });

  test("shows a new suggestion after an older one was dismissed", () => {
    expect(
      resolveActivePromptSuggestion({
        inputMode: "chat",
        placeholderOverride: undefined,
        isAgentRunning: false,
        readOnly: false,
        suggestion: "Commit these changes",
        dismissedSuggestion: "Run the unit tests",
      }),
    ).toBe("Commit these changes");
  });
});

describe("resolvePromptSuggestionKeyAction", () => {
  test("accepts on bare Tab when composer is empty", () => {
    expect(resolvePromptSuggestionKeyAction(keyEvent("Tab"), "Run the unit tests")).toEqual({
      type: "accept",
      text: "Run the unit tests",
    });
  });

  test("dismisses on bare Escape when composer is empty", () => {
    expect(resolvePromptSuggestionKeyAction(keyEvent("Escape"), "Run the unit tests")).toEqual({
      type: "dismiss",
      text: "Run the unit tests",
    });
  });

  test("ignores keys when composer has text, modifier is held, or no suggestion is active", () => {
    expect(
      resolvePromptSuggestionKeyAction(keyEvent("Tab", { text: "hi" }), "Run the unit tests"),
    ).toBeNull();
    expect(
      resolvePromptSuggestionKeyAction(
        keyEvent("Tab", { hasModifier: true }),
        "Run the unit tests",
      ),
    ).toBeNull();
    expect(resolvePromptSuggestionKeyAction(keyEvent("Tab"), null)).toBeNull();
    expect(resolvePromptSuggestionKeyAction(keyEvent("Enter"), "Run the unit tests")).toBeNull();
  });
});
