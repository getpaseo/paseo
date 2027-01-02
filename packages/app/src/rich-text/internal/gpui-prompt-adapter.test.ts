import { describe, expect, it, vi } from "vitest";
import { darkTheme, lightTheme } from "@/styles/theme";
import type {
  PromptEditorProps,
  PromptKeyEvent,
  PromptPaste,
  PromptSelection,
} from "../prompt/types";
import { createPromptLanguage } from "./grammar";
import {
  GpuiPromptEditorController,
  extractPromptTextViewStyle,
  promptPillThemeProps,
  promptTextThemeProps,
  resolvePromptTextTypography,
  tokenizePromptSpecs,
  type GpuiPromptCodec,
  type GpuiPromptEditorCommands,
} from "./gpui-prompt-adapter";

const TEST_CODEC: GpuiPromptCodec = {
  parseFiles: (filesJson) =>
    filesJson ? (JSON.parse(filesJson) as ReturnType<GpuiPromptCodec["parseFiles"]>) : [],
};

const PROMPT = createPromptLanguage({
  atStart: [{ name: "review", kind: "command" }],
  inline: [{ name: "tdd", kind: "skill" }],
});

const APPEARANCE = {
  fontFamily: ".SystemUIFont",
  fontSize: 15,
  lineHeight: 21,
  textColor: "#fafafa",
  placeholderColor: "#717574",
  caretColor: "#fafafa",
  selectionColor: "rgba(255, 255, 255, 0.2)",
};

function makeCommands() {
  const calls: string[] = [];
  return {
    calls,
    focus: vi.fn(() => {
      calls.push("focus");
    }),
    blur: vi.fn(() => {
      calls.push("blur");
    }),
    replaceText: vi.fn(() => {
      calls.push("replaceText");
    }),
    setTokens: vi.fn(() => {
      calls.push("setTokens");
    }),
    setSelection: vi.fn(() => {
      calls.push("setSelection");
    }),
    reset: vi.fn(() => {
      calls.push("reset");
    }),
    applyPaste: vi.fn(() => {
      calls.push("applyPaste");
    }),
  } satisfies GpuiPromptEditorCommands & { calls: string[] };
}

function makeProps(overrides: Partial<PromptEditorProps> = {}): PromptEditorProps {
  return {
    initialText: "",
    resetKey: "doc:0",
    documentKey: "doc",
    editable: true,
    autoFocus: false,
    minHeight: 33,
    maxHeight: 200,
    fullscreen: false,
    appearance: APPEARANCE,
    trailingInset: 0,
    reserveEnter: true,
    placeholder: "Message",
    accessibilityLabel: "Message",
    onChangeText: vi.fn(),
    onSelectionChange: vi.fn(),
    onFocus: vi.fn(),
    onBlur: vi.fn(),
    prompt: PROMPT,
    ...overrides,
  };
}

describe("tokenizePromptSpecs", () => {
  it("maps file, command, and skill tokens with UTF-16 offsets and respects editing vs sent phase", () => {
    const source = '/review "🎉" @"src/app/main.ts" /tdd';

    const editing = tokenizePromptSpecs(PROMPT, source, "editing");
    expect(editing).toHaveLength(2);
    expect(editing[0]).toMatchObject({
      kind: "command",
      label: "/review",
      text: "/review",
      title: "/review",
      startUtf16: 0,
      endUtf16: 7,
    });
    expect(editing[1]).toMatchObject({
      kind: "file",
      label: "main.ts",
      text: '@"src/app/main.ts"',
      title: "src/app/main.ts",
      startUtf16: 13,
      endUtf16: 31,
    });

    // In sent phase, EOF completes the trailing `/tdd` skill.
    const sent = tokenizePromptSpecs(PROMPT, source, "sent");
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({
      kind: "skill",
      label: "/tdd",
      text: "/tdd",
      title: "/tdd",
      startUtf16: 32,
      endUtf16: 36,
    });
  });

  it("returns empty list when prompt is omitted or text is empty", () => {
    expect(tokenizePromptSpecs(undefined, '/review @"a.ts" ', "sent")).toEqual([]);
    expect(tokenizePromptSpecs(PROMPT, "", "sent")).toEqual([]);
  });
});

describe("theme and typography mapping", () => {
  it("maps dark and light theme pill colors and keeps active match translucent", () => {
    const dark = promptTextThemeProps(darkTheme);
    const light = promptTextThemeProps(lightTheme);

    expect(dark.filePillBackgroundColor).toBe(darkTheme.colors.interactionHighlight);
    expect(dark.filePillTextColor).toBe(darkTheme.colors.foreground);
    expect(dark.accentPillBackgroundColor).toBe(darkTheme.colors.promptAccentFill);
    expect(dark.accentPillTextColor).toBe(darkTheme.colors.promptAccent);
    expect(dark.pillOutlineColor).toBe(darkTheme.colors.borderFocus);
    expect(dark.activeMatchHighlightColor).not.toBe(darkTheme.colors.statusWarning);
    expect(dark.activeMatchOutlineColor).toBe(darkTheme.colors.statusWarning);

    expect(light.filePillBackgroundColor).toBe(lightTheme.colors.interactionHighlight);
    expect(light.accentPillTextColor).toBe(lightTheme.colors.promptAccent);
    expect(promptPillThemeProps(darkTheme).accentPillTextColor).toBe(dark.accentPillTextColor);
  });

  it("computes default lineHeight when omitted and filters non-view styles", () => {
    const defaults = promptTextThemeProps(darkTheme);
    expect(resolvePromptTextTypography({ fontSize: 15 }, defaults)).toEqual({
      fontFamily: defaults.fontFamily,
      fontSize: 15,
      lineHeight: 21,
      textColor: defaults.textColor,
    });
    expect(
      resolvePromptTextTypography(
        { fontFamily: "Mono", fontSize: 14, lineHeight: 20, color: "#123456" },
        defaults,
      ),
    ).toEqual({
      fontFamily: "Mono",
      fontSize: 14,
      lineHeight: 20,
      textColor: "#123456",
    });

    expect(extractPromptTextViewStyle({ color: "#fff", fontSize: 15 })).toBeUndefined();
    expect(extractPromptTextViewStyle({ color: "#fff", marginTop: 4, flexShrink: 1 })).toEqual({
      marginTop: 4,
      flexShrink: 1,
    });
  });
});

describe("GpuiPromptEditorController", () => {
  it("queues handle commands issued before attach and flushes them in order", () => {
    const props = makeProps();
    const controller = new GpuiPromptEditorController(props, TEST_CODEC);
    const commands = makeCommands();

    controller.handle.replaceText("/review ", { start: 8, end: 8 }, { undoable: false });
    controller.handle.setSelection({ start: 2, end: 5 });
    controller.handle.focus();

    expect(controller.handle.getText()).toBe("/review ");
    expect(controller.handle.getSnapshot()).toEqual({
      text: "/review ",
      selection: { start: 2, end: 5 },
    });

    controller.attach(commands);

    expect(commands.calls).toEqual(["replaceText", "setSelection", "focus"]);
    expect(commands.replaceText).toHaveBeenCalledWith(
      "/review ",
      expect.arrayContaining([expect.objectContaining({ kind: "command", label: "/review" })]),
      { start: 8, end: 8 },
      false,
    );
    expect(commands.setSelection).toHaveBeenCalledWith(2, 5);
    expect(commands.focus).toHaveBeenCalledTimes(1);
    expect(props.onChangeText).not.toHaveBeenCalled();
    expect(props.onSelectionChange).not.toHaveBeenCalled();
  });

  it("keeps handle calls silent and defaults replaceText to undoable: true", () => {
    const onChangeText = vi.fn();
    const onSelectionChange = vi.fn();
    const props = makeProps({ onChangeText, onSelectionChange });
    const controller = new GpuiPromptEditorController(props, TEST_CODEC);
    const commands = makeCommands();
    controller.attach(commands);

    controller.handle.replaceText('@"src/a.ts" ');
    expect(commands.replaceText).toHaveBeenCalledWith(
      '@"src/a.ts" ',
      [expect.objectContaining({ kind: "file", label: "a.ts", title: "src/a.ts" })],
      { start: 12, end: 12 },
      true,
    );
    controller.handle.replaceText("plain", undefined, { undoable: false });
    expect(commands.replaceText).toHaveBeenLastCalledWith("plain", [], { start: 5, end: 5 }, false);
    controller.handle.reset();
    expect(commands.reset).toHaveBeenCalledWith("", []);
    expect(controller.handle.getSnapshot()).toEqual({ text: "", selection: { start: 0, end: 0 } });
    expect(onChangeText).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
  });

  it("re-tokenizes on typing (skipping plain-to-plain no-ops) and on prompt identity change", () => {
    const onChangeText = vi.fn();
    const props = makeProps({ onChangeText });
    const controller = new GpuiPromptEditorController(props, TEST_CODEC);
    const commands = makeCommands();
    controller.attach(commands);

    controller.onChangeText("hello");
    controller.onChangeText("hello world");
    expect(commands.setTokens).not.toHaveBeenCalled();

    controller.onChangeText("/review hello");
    expect(commands.setTokens).toHaveBeenCalledTimes(1);
    expect(commands.setTokens).toHaveBeenLastCalledWith("/review hello", [
      expect.objectContaining({ kind: "command", label: "/review" }),
    ]);

    // Deleting the token clears it back to empty.
    controller.onChangeText("hello");
    expect(commands.setTokens).toHaveBeenCalledTimes(2);
    expect(commands.setTokens).toHaveBeenLastCalledWith("hello", []);

    // Subsequent edits continue clearing until a full reset/replace confirms the buffer,
    // so a stale native rejection cannot leave an invalidated pill highlighted.
    controller.onChangeText("/deploy ");
    expect(commands.setTokens).toHaveBeenCalledTimes(3);
    expect(commands.setTokens).toHaveBeenLastCalledWith("/deploy ", []);

    // Prompt identity change re-tokenizes the current text without altering undo history.
    const nextPrompt = createPromptLanguage({
      atStart: [{ name: "deploy", kind: "command" }],
      inline: [],
    });
    controller.update(makeProps({ onChangeText, prompt: nextPrompt }));
    expect(commands.setTokens).toHaveBeenCalledTimes(4);
    expect(commands.setTokens).toHaveBeenLastCalledWith("/deploy ", [
      expect.objectContaining({ kind: "command", label: "/deploy" }),
    ]);
  });

  it("drops stale queued commands when documentKey changes while keeping actual native focus state", () => {
    // 1. Unattached editor clears pending focus and queued commands on documentKey change.
    const unattached = new GpuiPromptEditorController(
      makeProps({ documentKey: "a", resetKey: "a:0" }),
      TEST_CODEC,
    );
    unattached.handle.focus();
    unattached.handle.replaceText("stale");
    unattached.update(makeProps({ documentKey: "b", resetKey: "b:0", initialText: "fresh draft" }));
    const unattachedCommands = makeCommands();
    unattached.attach(unattachedCommands);

    expect(unattached.handle.isFocused()).toBe(false);
    expect(unattached.handle.getText()).toBe("fresh draft");
    expect(unattachedCommands.replaceText).not.toHaveBeenCalled();
    expect(unattachedCommands.focus).not.toHaveBeenCalled();

    // 2. Attached focused editor keeps isFocused() true across documentKey switch because native reset preserves focus.
    const attached = new GpuiPromptEditorController(
      makeProps({ documentKey: "a", resetKey: "a:0" }),
      TEST_CODEC,
    );
    attached.attach(makeCommands());
    attached.onFocus();
    expect(attached.handle.isFocused()).toBe(true);

    attached.update(makeProps({ documentKey: "b", resetKey: "b:0", initialText: "fresh draft" }));
    expect(attached.handle.isFocused()).toBe(true);
    expect(attached.handle.getText()).toBe("fresh draft");

    attached.onBlur();
    expect(attached.handle.isFocused()).toBe(false);
  });

  it("forwards UI-thread key snapshot and completes paste delegation with applyPaste", () => {
    const receivedKeys: PromptKeyEvent[] = [];
    const receivedPastes: PromptPaste[] = [];
    const onPaste = vi.fn((paste: PromptPaste) => {
      receivedPastes.push(paste);
      return paste.files.length > 0 ? null : `inserted:${paste.text}`;
    });
    const controller = new GpuiPromptEditorController(
      makeProps({
        onKeyPress: (event) => receivedKeys.push(event),
        onPaste,
      }),
      TEST_CODEC,
    );
    const commands = makeCommands();
    controller.attach(commands);

    controller.onKeyPress({
      key: "ArrowDown",
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      text: "@app",
      selectionStart: 4,
      selectionEnd: 4,
    });
    expect(receivedKeys).toHaveLength(1);
    expect(receivedKeys[0].snapshot).toEqual({
      text: "@app",
      selection: { start: 4, end: 4 } satisfies PromptSelection,
    });
    expect(controller.handle.getSnapshot()).toEqual(receivedKeys[0].snapshot);

    controller.onPaste({ pasteSeq: 1, text: "hello", filesJson: "[]" });
    expect(commands.applyPaste).toHaveBeenNthCalledWith(1, 1, "inserted:hello");

    controller.onPaste({
      pasteSeq: 2,
      text: "caption",
      filesJson: JSON.stringify([
        { uri: "file:///tmp/a.png", fileName: "a.png", fileSize: 12, type: "image/png" },
      ]),
    });
    expect(receivedPastes[1].files).toEqual([
      {
        kind: "uri",
        uri: "file:///tmp/a.png",
        fileName: "a.png",
        fileSize: 12,
        type: "image/png",
      },
    ]);
    expect(commands.applyPaste).toHaveBeenNthCalledWith(2, 2, "");
  });
});
