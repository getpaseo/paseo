import { describe, expect, it } from "vitest";
import type { KeyboardInputEvent } from "@/keyboard";
import {
  createEnterToUnarchiveHandler,
  showsEnterToUnarchiveHint,
} from "./use-enter-to-unarchive.gpui";

function keyEvent(overrides: Partial<KeyboardInputEvent> = {}): KeyboardInputEvent {
  let prevented = false;
  return {
    key: "Enter",
    code: "Enter",
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
    ...overrides,
    get prevented() {
      return prevented;
    },
  } as KeyboardInputEvent & { readonly prevented: boolean };
}

describe("useEnterToUnarchive (GPUI)", () => {
  it("shows the Enter shortcut hint on GPUI", () => {
    expect(showsEnterToUnarchiveHint).toBe(true);
  });

  it("unarchives on unmodified Enter when no text input has focus", () => {
    let unarchived = 0;
    const handler = createEnterToUnarchiveHandler({
      hasFocusedTextInput: () => false,
      onUnarchive: () => {
        unarchived += 1;
      },
    });

    const event = keyEvent() as KeyboardInputEvent & { readonly prevented: boolean };
    expect(handler(event)).toBe(true);
    expect(event.prevented).toBe(true);
    expect(unarchived).toBe(1);
  });

  it("ignores repeated Enter, modified Enter, other keys, and focused text inputs", () => {
    let unarchived = 0;
    let textInputFocused = false;
    const handler = createEnterToUnarchiveHandler({
      hasFocusedTextInput: () => textInputFocused,
      onUnarchive: () => {
        unarchived += 1;
      },
    });

    expect(handler(keyEvent({ key: "Space" }))).toBe(false);
    expect(handler(keyEvent({ repeat: true }))).toBe(false);
    expect(handler(keyEvent({ metaKey: true }))).toBe(false);
    expect(handler(keyEvent({ ctrlKey: true }))).toBe(false);
    expect(handler(keyEvent({ altKey: true }))).toBe(false);
    expect(handler(keyEvent({ shiftKey: true }))).toBe(false);

    textInputFocused = true;
    expect(handler(keyEvent())).toBe(false);
    expect(unarchived).toBe(0);
  });
});
