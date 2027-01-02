import { describe, expect, it } from "vitest";

import {
  createTerminalTextInputState,
  resolveTerminalInputFocusRequest,
  TERMINAL_INPUT_CONTEXT_MENU_HIDDEN,
  TERMINAL_INPUT_HITBOX_SIZE,
} from "./terminal-input.native";
import type { HardwareTerminalKey } from "@/keyboard";
import { overlays } from "@/keyboard/internal/overlays";
import { encodeTerminalKeyInput } from "@getpaseo/protocol/terminal-key-input";
import {
  createHardwareTerminalKeyHandler,
  createNativeTerminalKeyEvent,
  resolveHardwareTerminalKey,
} from "./terminal-key-events";

function sentToTerminal(press: Partial<HardwareTerminalKey> & { key: string }): string[] {
  const sent: string[] = [];
  const handleKey = createHardwareTerminalKeyHandler({
    sendInput: (data) => sent.push(data),
    sendKey: (event) => sent.push(encodeTerminalKeyInput(event)),
  });
  handleKey({ ctrl: false, alt: false, meta: false, ...press });
  return sent;
}

describe("native terminal typed input", () => {
  function inputData(change: { data: string; shouldClear: boolean }): string {
    return change.data;
  }

  it("dispatches appended text once and ignores reset clears", () => {
    const input = createTerminalTextInputState();

    expect(inputData(input.receiveTextChange("h"))).toEqual("h");
    expect(inputData(input.receiveTextChange("hi"))).toEqual("i");

    input.reset();

    expect(input.receiveTextChange("")).toEqual({ data: "", shouldClear: false });
    expect(inputData(input.receiveTextChange(" there"))).toEqual(" there");
  });

  it("dispatches single-line multi-character inserts as one text payload", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("npm run typecheck")).toEqual({
      data: "npm run typecheck",
      shouldClear: false,
    });
  });

  it("dispatches printable keypresses when focused input does not report text changes", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveKeyPress("p")).toEqual({ data: "p", shouldClear: false });
    expect(input.receiveKeyPress("w")).toEqual({ data: "w", shouldClear: false });
    expect(input.receiveKeyPress("d")).toEqual({ data: "d", shouldClear: false });
    expect(input.receiveKeyPress("Enter")).toEqual({ data: "\r", shouldClear: true });
  });

  it("does not duplicate printable keypresses when the native text change also arrives", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveKeyPress("p")).toEqual({ data: "p", shouldClear: false });
    expect(input.receiveTextChange("p")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveKeyPress("w")).toEqual({ data: "w", shouldClear: false });
    expect(input.receiveTextChange("pw")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveKeyPress("d")).toEqual({ data: "d", shouldClear: false });
    expect(input.receiveTextChange("pwd")).toEqual({ data: "", shouldClear: false });
  });

  it("keeps anticipated text aligned after software keyboard Backspace", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveKeyPress("a")).toEqual({ data: "a", shouldClear: false });
    expect(input.receiveKeyPress("b")).toEqual({ data: "b", shouldClear: false });
    expect(input.receiveKeyPress("c")).toEqual({ data: "c", shouldClear: false });
    expect(input.receiveKeyPress("Backspace")).toEqual({ data: "\x7f", shouldClear: false });
    expect(input.receiveTextChange("ab")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveKeyPress("X")).toEqual({ data: "X", shouldClear: false });
    expect(input.receiveTextChange("abX")).toEqual({ data: "", shouldClear: false });
  });

  it("does not dispatch raw multiline hidden-input paste", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("printf one\nprintf two")).toEqual({
      data: "",
      shouldClear: true,
    });
  });

  it("does not dispatch raw carriage-return hidden-input paste", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("printf one\rprintf two")).toEqual({
      data: "",
      shouldClear: true,
    });
  });

  it("does not translate replacement edits into terminal text", () => {
    const input = createTerminalTextInputState();

    expect(inputData(input.receiveTextChange("abc"))).toEqual("abc");
    expect(input.receiveTextChange("aXc")).toEqual({ data: "", shouldClear: false });
  });

  it("clears accumulated hidden input text after terminal submit", () => {
    const input = createTerminalTextInputState();

    for (const key of "echo hello") {
      input.receiveKeyPress(key);
    }
    expect(input.receiveKeyPress("Enter")).toEqual({ data: "\r", shouldClear: true });

    input.reset();

    expect(input.receiveTextChange("")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveTextChange("y")).toEqual({ data: "y", shouldClear: false });
  });

  it("ignores late newline text change after Return keypress submits", () => {
    const input = createTerminalTextInputState();

    for (const key of "echo hello") {
      input.receiveKeyPress(key);
    }
    expect(input.receiveKeyPress("Enter")).toEqual({ data: "\r", shouldClear: true });

    input.reset();

    expect(input.receiveTextChange("echo hello\n")).toEqual({ data: "", shouldClear: false });
  });

  it("accepts the same long keyboard clipboard item twice", () => {
    const input = createTerminalTextInputState();
    const longText = "x".repeat(512);

    expect(input.receiveTextChange(longText)).toEqual({ data: longText, shouldClear: false });

    input.reset();

    expect(input.receiveTextChange(longText)).toEqual({ data: longText, shouldClear: false });
  });

  it("translates software keyboard terminal control keys", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveKeyPress("Backspace")).toEqual({ data: "\x7f", shouldClear: false });
    expect(input.receiveKeyPress("Enter")).toEqual({ data: "\r", shouldClear: true });
    expect(input.receiveKeyPress("Return")).toEqual({ data: "\r", shouldClear: true });
    expect(input.receiveKeyPress("return")).toEqual({ data: "\r", shouldClear: true });
    expect(input.receiveTextChange("hello\n")).toEqual({ data: "", shouldClear: true });
  });

  it("emits semantic terminal key events for native arrow keypresses", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveKeyPress("ArrowUp")).toEqual({
      data: "",
      key: "ArrowUp",
      shouldClear: false,
    });
  });

  it("identifies hardware arrows by code and keeps their modifiers", () => {
    // UIKit leaves `key` as a sentinel for Left/Right, so the code leads.
    expect(resolveHardwareTerminalKey({ key: "\uF702", code: "ArrowLeft" })).toBe("ArrowLeft");
    expect(resolveHardwareTerminalKey({ key: "ArrowUp", code: "" })).toBe("ArrowUp");
    expect(resolveHardwareTerminalKey({ key: "a", code: "KeyA" })).toBeNull();
    expect(createNativeTerminalKeyEvent("ArrowDown", { shift: true, alt: true })).toEqual({
      key: "ArrowDown",
      ctrl: false,
      shift: true,
      alt: true,
      meta: false,
    });
  });

  it.each([
    { name: "Ctrl+L", press: { key: "l", ctrl: true }, expected: "\x0c" },
    { name: "Ctrl+D", press: { key: "d", ctrl: true }, expected: "\x04" },
    { name: "Escape", press: { key: "Escape" }, expected: "\x1b" },
    { name: "ArrowUp", press: { key: "ArrowUp" }, expected: "\x1b[A" },
    { name: "Option+ArrowLeft", press: { key: "ArrowLeft", alt: true }, expected: "\x1bb" },
    { name: "Option+ArrowRight", press: { key: "ArrowRight", alt: true }, expected: "\x1bf" },
    { name: "Cmd+ArrowLeft", press: { key: "ArrowLeft", meta: true }, expected: "\x01" },
    { name: "Cmd+ArrowRight", press: { key: "ArrowRight", meta: true }, expected: "\x05" },
    { name: "Option+Backspace", press: { key: "Backspace", alt: true }, expected: "\x1b\x7f" },
  ])("sends $name from a physical keyboard as the shell expects", ({ press, expected }) => {
    expect(sentToTerminal(press)).toEqual([expected]);
  });

  it.each([
    { manageFocus: true, expected: [] },
    { manageFocus: false, expected: ["\x0c"] },
  ])(
    "yields physical keys only to an overlay that takes focus: $manageFocus",
    ({ manageFocus, expected }) => {
      const closeOverlay = overlays.register({
        manageFocus,
        getLayer: () => 0,
        getKeys: () => ["Escape"],
        onKeyDown: () => false,
      });
      const sent = sentToTerminal({ key: "l", ctrl: true });
      closeOverlay();
      expect(sent).toEqual(expected);
    },
  );

  it("keeps the hidden input from owning terminal long-press selection", () => {
    expect({
      contextMenuHidden: TERMINAL_INPUT_CONTEXT_MENU_HIDDEN,
      hitboxSize: TERMINAL_INPUT_HITBOX_SIZE,
    }).toEqual({
      contextMenuHidden: true,
      hitboxSize: 1,
    });
  });

  it("does not disturb an already-focused input while the keyboard is visible", () => {
    expect(
      resolveTerminalInputFocusRequest({ isInputFocused: true, isKeyboardVisible: true }),
    ).toEqual("none");
    expect(
      resolveTerminalInputFocusRequest({ isInputFocused: true, isKeyboardVisible: false }),
    ).toEqual("refocus");
    expect(
      resolveTerminalInputFocusRequest({ isInputFocused: false, isKeyboardVisible: false }),
    ).toEqual("focus");
  });

  it("accepts the same keyboard clipboard item after terminal focus synchronization", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("echo clipboard item")).toEqual({
      data: "echo clipboard item",
      shouldClear: false,
    });

    input.reset();

    expect(input.receiveTextChange("echo clipboard item")).toEqual({
      data: "echo clipboard item",
      shouldClear: false,
    });
  });

  it("does not replay a stale IME suggestion when the native clear leaves composing text behind", () => {
    const input = createTerminalTextInputState();
    let typed = "";

    for (const key of "resta") {
      typed += key;
      input.receiveKeyPress(key);
      input.receiveTextChange(typed);
    }

    expect(input.receiveTextChange("restaurant ")).toEqual({
      data: "urant ",
      shouldClear: false,
    });

    expect(input.receiveTextChange("restaurant x")).toEqual({
      data: "x",
      shouldClear: false,
    });
  });

  it("types Hangul by rubbing out the syllable the IME rewrites in place", () => {
    const input = createTerminalTextInputState();

    // 한글: the composing syllable is rewritten on every jamo, never appended.
    expect(input.receiveTextChange("ㅎ")).toEqual({ data: "ㅎ", shouldClear: false });
    expect(input.receiveTextChange("하")).toEqual({ data: "\x7f하", shouldClear: false });
    expect(input.receiveTextChange("한")).toEqual({ data: "\x7f한", shouldClear: false });
    expect(input.receiveTextChange("한ㄱ")).toEqual({ data: "ㄱ", shouldClear: false });
    expect(input.receiveTextChange("한그")).toEqual({ data: "\x7f그", shouldClear: false });
    expect(input.receiveTextChange("한글")).toEqual({ data: "\x7f글", shouldClear: false });
  });

  it("types Hangul when a final consonant migrates into the next syllable", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("안")).toEqual({ data: "안", shouldClear: false });
    // Typing ㅣ moves ㄴ off 안 and onto the new syllable: 안 → 아니.
    expect(input.receiveTextChange("아니")).toEqual({ data: "\x7f아니", shouldClear: false });
  });

  it("commits a Chinese pinyin reading as Han characters", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("n")).toEqual({ data: "n", shouldClear: false });
    expect(input.receiveTextChange("ni")).toEqual({ data: "i", shouldClear: false });
    expect(input.receiveTextChange("nih")).toEqual({ data: "h", shouldClear: false });
    expect(input.receiveTextChange("niha")).toEqual({ data: "a", shouldClear: false });
    expect(input.receiveTextChange("nihao")).toEqual({ data: "o", shouldClear: false });
    expect(input.receiveTextChange("你好")).toEqual({
      data: "\x7f\x7f\x7f\x7f\x7f你好",
      shouldClear: false,
    });
  });

  it("updates a multi-character Chinese candidate", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("nihao")).toEqual({ data: "nihao", shouldClear: false });
    expect(input.receiveTextChange("你好")).toEqual({
      data: "\x7f\x7f\x7f\x7f\x7f你好",
      shouldClear: false,
    });
    expect(input.receiveTextChange("拟好")).toEqual({
      data: "\x7f\x7f拟好",
      shouldClear: false,
    });
  });

  it("commits and converts a Japanese reading", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("nihongo")).toEqual({ data: "nihongo", shouldClear: false });
    expect(input.receiveTextChange("にほんご")).toEqual({
      data: "\x7f\x7f\x7f\x7f\x7f\x7f\x7fにほんご",
      shouldClear: false,
    });
    expect(input.receiveTextChange("日本語")).toEqual({
      data: "\x7f\x7f\x7f\x7f日本語",
      shouldClear: false,
    });
  });

  it("does not dispatch Hangul through the keypress path", () => {
    const input = createTerminalTextInputState();

    // The IME reports the jamo it is composing; the text change reports the
    // syllable. Dispatching both would put two conflicting characters on the wire.
    expect(input.receiveKeyPress("ㅎ")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveTextChange("ㅎ")).toEqual({ data: "ㅎ", shouldClear: false });
    expect(input.receiveKeyPress("ㅏ")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveTextChange("하")).toEqual({ data: "\x7f하", shouldClear: false });
  });

  it("still swallows non-CJK replacement edits", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("teh")).toEqual({ data: "teh", shouldClear: false });
    expect(input.receiveTextChange("the")).toEqual({ data: "", shouldClear: false });
  });

  it("does not treat a non-Hangul trailing edit as composition", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("ls -a")).toEqual({ data: "ls -a", shouldClear: false });
    expect(input.receiveTextChange("ls -l")).toEqual({ data: "", shouldClear: false });
  });

  it("keeps anticipated text aligned when Backspace decomposes a syllable", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("한")).toEqual({ data: "한", shouldClear: false });
    // The rubout already removed the whole syllable, so the redraw is a plain append.
    expect(input.receiveKeyPress("Backspace")).toEqual({ data: "\x7f", shouldClear: false });
    expect(input.receiveTextChange("하")).toEqual({ data: "하", shouldClear: false });
  });

  it("keeps CJK composition enabled after Backspace removes an emoji", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("😀")).toEqual({ data: "😀", shouldClear: false });
    expect(input.receiveKeyPress("Backspace")).toEqual({ data: "\x7f", shouldClear: false });

    expect(input.receiveTextChange("nihao")).toEqual({ data: "nihao", shouldClear: false });
    expect(input.receiveTextChange("你好")).toEqual({
      data: "\x7f\x7f\x7f\x7f\x7f你好",
      shouldClear: false,
    });
  });

  it("stops rubbing out once a swallowed replacement leaves the terminal ahead", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("teh")).toEqual({ data: "teh", shouldClear: false });
    // Swallowed: the terminal still holds teh while the buffer moved to the.
    expect(input.receiveTextChange("the")).toEqual({ data: "", shouldClear: false });
    // A composition rewrite here would delete text from an already-desynced terminal.
    expect(input.receiveTextChange("他们")).toEqual({ data: "", shouldClear: false });
  });

  it("does not backspace terminal content after a swallowed replacement", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("teh")).toEqual({ data: "teh", shouldClear: false });
    expect(input.receiveTextChange("the")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveKeyPress("Backspace")).toEqual({ data: "", shouldClear: false });
    expect(input.receiveTextChange("th")).toEqual({ data: "", shouldClear: false });
  });

  it("keeps replacement desync protection after Backspace empties the hidden input", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("teh")).toEqual({ data: "teh", shouldClear: false });
    // Autocorrect changes the buffer but cannot rewrite the terminal.
    expect(input.receiveTextChange("the")).toEqual({ data: "", shouldClear: false });

    for (const text of ["th", "t", ""]) {
      expect(input.receiveKeyPress("Backspace")).toEqual({ data: "", shouldClear: false });
      expect(input.receiveTextChange(text)).toEqual({ data: "", shouldClear: false });
    }

    expect(input.receiveTextChange("nihao")).toEqual({ data: "nihao", shouldClear: false });
    // The terminal still contains `teh`, so this must not rub it out.
    expect(input.receiveTextChange("你好")).toEqual({ data: "", shouldClear: false });
  });

  it("resumes composition once the line is cleared", () => {
    const input = createTerminalTextInputState();

    expect(input.receiveTextChange("teh")).toEqual({ data: "teh", shouldClear: false });
    expect(input.receiveTextChange("the")).toEqual({ data: "", shouldClear: false });

    input.reset();

    expect(input.receiveTextChange("nihao")).toEqual({ data: "nihao", shouldClear: false });
    expect(input.receiveTextChange("你好")).toEqual({
      data: "\x7f\x7f\x7f\x7f\x7f你好",
      shouldClear: false,
    });
  });
});
