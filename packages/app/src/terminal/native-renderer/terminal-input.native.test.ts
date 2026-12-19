import { describe, expect, it } from "vitest";

import { resolvePendingModifierDataInput } from "@/utils/terminal-keys";
import { TerminalFilePasteQueue } from "../file-paste";
import {
  createTerminalEditSession,
  createTerminalEditState,
  type TerminalInputEdit,
} from "./terminal-input-edits";
import {
  resolveTerminalInputFocusRequest,
  TERMINAL_INPUT_HITBOX_SIZE,
} from "./terminal-input.types";
import {
  createNativeTerminalKeyEvent,
  resolveHardwareTerminalKey,
  resolveNativeTerminalKey,
} from "./terminal-key-events";

interface TestEdit extends Partial<TerminalInputEdit> {
  sentUnchanged?: boolean;
}

function createInput() {
  const state = createTerminalEditState();
  let cancellations = 0;
  let modifierClears = 0;
  const session = createTerminalEditSession({
    cancelFilePastes() {
      cancellations++;
    },
    clearModifiers() {
      modifierClears++;
    },
  });
  let lastSequence = 0;

  function send({
    sequence = lastSequence + 1,
    kind = "edit",
    composing = false,
    removed = "",
    inserted = "",
    sentUnchanged = true,
  }: TestEdit): string[] {
    lastSequence = Math.max(lastSequence, sequence);
    const data: string[] = [];
    session.receive({
      state,
      edit: { sequence, composing, kind, removed, inserted },
      dispatch(payload) {
        data.push(payload);
        return sentUnchanged;
      },
    });
    return data;
  }

  return {
    send,
    reset: session.reset,
    isComposing: state.isComposing,
    allowAction: session.allowAction,
    beginPaste: session.beginPaste,
    cancellations: () => cancellations,
    modifierClears: () => modifierClears,
  };
}

describe("terminal keyboard and paste actions", () => {
  it("clears pending Ctrl before a first partial commit can turn c into Ctrl+C", () => {
    const pendingModifiers = { ctrl: true, shift: false, alt: false };
    const session = createTerminalEditSession({
      cancelFilePastes: () => {},
      clearModifiers() {
        pendingModifiers.ctrl = false;
      },
    });
    const state = createTerminalEditState();
    const modes: string[] = [];
    function dispatch(data: string): boolean {
      const result = resolvePendingModifierDataInput({
        data,
        source: "terminal",
        pendingModifiers,
      });
      modes.push(result.mode);
      return result.mode === "raw";
    }
    const edit: TerminalInputEdit = {
      sequence: 1,
      kind: "edit",
      composing: true,
      removed: "",
      inserted: "c",
    };
    session.receive({ state, edit, dispatch });
    expect(modes).toEqual(["raw"]);
    session.receive({ state, edit: { ...edit, sequence: 2, composing: false }, dispatch });
    expect(modes).toEqual(["raw", "raw"]);
  });

  it("clears modifiers on composition, blur and pane reset, but not on a stale edit", () => {
    const { send, reset, modifierClears } = createInput();
    expect(send({ inserted: "c" })).toEqual(["c"]);
    expect(send({ sequence: 1, kind: "composition", composing: true })).toEqual([]);
    expect(modifierClears()).toBe(0);
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(modifierClears()).toBe(1);
    expect(send({ inserted: "现在" })).toEqual(["现在"]);
    expect(send({ sequence: 2, kind: "reset" })).toEqual([]);
    expect(modifierClears()).toBe(1);
    expect(send({ kind: "reset" })).toEqual([]);
    expect(modifierClears()).toBe(2);
    reset();
    expect(modifierClears()).toBe(3);
  });

  it("keeps actions out of the marked reading but allows partial commits", () => {
    const { send, allowAction, beginPaste, cancellations } = createInput();
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(allowAction("Enter")).toBe(false);
    expect(allowAction("ArrowUp")).toBe(false);
    expect(allowAction(null)).toBe(false);
    expect(beginPaste()).toBeNull();
    expect(send({ inserted: "你", composing: true })).toEqual(["你"]);
    expect(allowAction("Enter")).toBe(false);
    expect(cancellations()).toBe(1);
    expect(send({ inserted: "好" })).toEqual(["好"]);
    expect(allowAction("Enter")).toBe(true);
  });

  it("discards both virtual and native Enter during a clipboard read", () => {
    const { send, allowAction, beginPaste } = createInput();
    const finish = beginPaste();
    expect(beginPaste()).toBeNull();
    expect(send({ inserted: "x" })).toEqual(["x"]);
    expect(allowAction("Enter")).toBe(false);
    expect(send({ kind: "return" })).toEqual([]);
    expect(allowAction("ArrowRight")).toBe(true);
    expect(finish?.()).toBe(true);
    expect(finish?.()).toBe(false);
    expect(allowAction("Enter")).toBe(true);
    expect(send({ kind: "return" })).toEqual(["\r"]);
  });

  it("rejects a stale clipboard result even after composition ended", () => {
    const { send, beginPaste, allowAction, cancellations } = createInput();
    const stale = beginPaste();
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ inserted: "现在" })).toEqual(["现在"]);
    expect(cancellations()).toBe(1);
    const current = beginPaste();
    expect(stale?.()).toBe(false);
    expect(allowAction("Enter")).toBe(false);
    expect(current?.()).toBe(true);
  });

  it("cancels file pastes on native blur and clipboard reads on any reset", () => {
    const { send, reset, beginPaste, cancellations } = createInput();
    const stale = beginPaste();
    expect(send({ kind: "reset" })).toEqual([]);
    expect(stale?.()).toBe(false);
    const current = beginPaste();
    expect(send({ kind: "reset", sequence: 1 })).toEqual([]);
    expect(current?.()).toBe(true);
    const oldTerminal = beginPaste();
    reset();
    expect(oldTerminal?.()).toBe(false);
    expect(cancellations()).toBe(1);
  });

  it("leaves a pending file paste for the disconnect handler to report exactly once", () => {
    const queue = new TerminalFilePasteQueue({
      onUploadingChange: () => {},
      onUploaded: () => {},
      onFailure: () => {},
    });
    const session = createTerminalEditSession({
      cancelFilePastes: () => queue.cancel(),
      clearModifiers: () => {},
    });
    const file = { fileName: "a.png", mimeType: "image/png", bytes: new Uint8Array([1]) };
    queue.add(Promise.resolve(file), { upload: async () => "/host/a.png", paste: () => {} });

    session.reset();
    expect(queue.cancel()).toBe(true);
    expect(queue.cancel()).toBe(false);
  });

  it("does not rewrite across a toolbar action or a completed paste", () => {
    const { send, allowAction, beginPaste } = createInput();
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(allowAction("ArrowLeft")).toBe(true);
    expect(send({ removed: "안", inserted: "아니" })).toEqual([]);
    expect(allowAction("Enter")).toBe(true);
    expect(send({ inserted: "ㅎ" })).toEqual(["ㅎ"]);
    expect(send({ removed: "ㅎ", inserted: "하" })).toEqual(["\x7f하"]);
    const finish = beginPaste();
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(finish?.()).toBe(true);
    expect(send({ removed: "안", inserted: "아니" })).toEqual([]);
  });

  it("accepts a new editor's first event without inheriting the previous read", () => {
    const session = createTerminalEditSession({
      cancelFilePastes: () => {},
      clearModifiers: () => {},
    });
    const delivered: string[] = [];
    function dispatch(data: string): boolean {
      delivered.push(data);
      return true;
    }
    const edit: TerminalInputEdit = {
      sequence: 1,
      kind: "edit",
      composing: false,
      removed: "",
      inserted: "a",
    };
    const first = createTerminalEditState();
    const next = createTerminalEditState();
    session.receive({ state: first, edit, dispatch });
    const stale = session.beginPaste();
    session.receive({ state: next, edit: { ...edit, inserted: "b" }, dispatch });
    expect(stale?.()).toBe(false);
    const current = session.beginPaste();
    session.receive({ state: first, edit, dispatch });
    expect(current?.()).toBe(true);
    expect(delivered).toEqual(["a", "b"]);
  });
});

describe("native terminal typed input", () => {
  it("sends only the committed 现在 after iOS Shuangpin composition", () => {
    const { send } = createInput();

    // The native view keeps the changing xmzd reading local. Check every
    // payload: replaying letters followed by DEL also gives the right line.
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ inserted: "现在" })).toEqual(["现在"]);
    expect(send({ kind: "composition" })).toEqual([]);
  });

  it("sends a confirmed prefix while the next syllable is still marked", () => {
    const { send, isComposing } = createInput();
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ inserted: "你", composing: true })).toEqual(["你"]);
    expect(isComposing()).toBe(true);
    expect(send({ inserted: "好" })).toEqual(["好"]);
    expect(isComposing()).toBe(false);
    expect(send({ kind: "return" })).toEqual(["\r"]);
  });

  it("keeps a late or duplicated event from reopening or ending composition", () => {
    const { send, isComposing } = createInput();
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ sequence: 1, kind: "reset" })).toEqual([]);
    expect(isComposing()).toBe(true);
    expect(send({ inserted: "现在" })).toEqual(["现在"]);
    expect(send({ sequence: 1, kind: "composition", composing: true })).toEqual([]);
    expect(isComposing()).toBe(false);
  });

  it("keeps virtual keys blocked through dispatch of the final candidate", () => {
    const state = createTerminalEditState();
    const session = createTerminalEditSession({
      cancelFilePastes: () => {},
      clearModifiers: () => {},
    });
    const event = {
      kind: "composition",
      composing: true,
      removed: "",
      inserted: "",
      sequence: 1,
    } satisfies TerminalInputEdit;
    session.receive({ state, edit: event, dispatch: () => true });
    const commit: TerminalInputEdit = {
      kind: "edit",
      composing: false,
      removed: "",
      inserted: "现在",
      sequence: 2,
    };
    const dispatched: string[] = [];
    session.receive({
      state,
      edit: commit,
      dispatch(data) {
        expect(session.allowAction("Enter")).toBe(false);
        dispatched.push(data);
        return true;
      },
    });
    expect(dispatched).toEqual(["现在"]);
    expect(session.allowAction("Enter")).toBe(true);
  });

  it("keeps the same candidate twice when chosen in two independent edits", () => {
    const { send } = createInput();
    for (let i = 0; i < 2; i++) {
      expect(send({ kind: "composition", composing: true })).toEqual([]);
      expect(send({ inserted: "先" })).toEqual(["先"]);
    }
  });

  it("does not submit or erase terminal text while choosing a candidate", () => {
    const { send } = createInput();
    expect(send({ inserted: "pwd" })).toEqual(["pwd"]);
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ kind: "delete", composing: true })).toEqual([]);
    expect(send({ kind: "return" })).toEqual([]);
    expect(send({ kind: "reset" })).toEqual([]);
    expect(send({ inserted: "y" })).toEqual(["y"]);
  });

  it("does not rewrite across the boundary of a marked reading", () => {
    const { send } = createInput();
    expect(send({ inserted: "ni" })).toEqual(["ni"]);
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ removed: "ni", inserted: "你" })).toEqual([]);
    expect(send({ inserted: "!" })).toEqual(["!"]);
  });

  it("never rubs out a committed candidate on a later unmarked rewrite", () => {
    const { send } = createInput();
    expect(send({ kind: "composition", composing: true })).toEqual([]);
    expect(send({ inserted: "现在" })).toEqual(["现在"]);
    expect(send({ removed: "在", inserted: "再" })).toEqual([]);
    expect(send({ inserted: "!" })).toEqual(["!"]);
    expect(send({ kind: "delete", removed: "!" })).toEqual(["\x7f"]);
  });

  it("allows an explicit Backspace and a new unmarked syllable after partial commits", () => {
    const { send } = createInput();
    expect(send({ inserted: "现", composing: true })).toEqual(["现"]);
    expect(send({ inserted: "在" })).toEqual(["在"]);
    expect(send({ kind: "delete", removed: "在" })).toEqual(["\x7f"]);
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(send({ removed: "안", inserted: "아니" })).toEqual(["\x7f아니"]);
  });

  it("lets Backspace erase fresh marked commits without reaching an older swallowed edit", () => {
    const { send } = createInput();
    expect(send({ inserted: "teh" })).toEqual(["teh"]);
    expect(send({ removed: "eh", inserted: "he" })).toEqual([]);
    expect(send({ inserted: "现", composing: true })).toEqual(["现"]);
    expect(send({ inserted: "在" })).toEqual(["在"]);
    expect(send({ kind: "delete", removed: "在" })).toEqual(["\x7f"]);
    expect(send({ kind: "delete", removed: "现" })).toEqual(["\x7f"]);
    expect(send({ kind: "delete", removed: "e" })).toEqual([]);
  });

  it("dispatches consecutive printable edits one at a time, ignoring duplicate callbacks", () => {
    const { send } = createInput();
    expect(send({ sequence: 1, inserted: "p" })).toEqual(["p"]);
    expect(send({ sequence: 1, inserted: "p" })).toEqual([]);
    expect(send({ inserted: "w" })).toEqual(["w"]);
    expect(send({ inserted: "d" })).toEqual(["d"]);
    expect(send({ kind: "return" })).toEqual(["\r"]);
    expect(send({ inserted: "pwd\n" })).toEqual([]);
    expect(send({ inserted: "y" })).toEqual(["y"]);
  });

  it("handles Backspace immediately after an append and with an empty hidden input", () => {
    const { send } = createInput();
    expect(send({ inserted: "a" })).toEqual(["a"]);
    expect(send({ kind: "delete", removed: "a" })).toEqual(["\x7f"]);
    expect(send({ kind: "delete" })).toEqual(["\x7f"]);
    expect(send({ inserted: "X" })).toEqual(["X"]);
  });

  it("sends a keyboard suggestion as one suffix without replaying earlier text", () => {
    const { send } = createInput();
    expect(send({ inserted: "resta" })).toEqual(["resta"]);
    expect(send({ inserted: "urant " })).toEqual(["urant "]);
    expect(send({ inserted: "x" })).toEqual(["x"]);
  });

  it.each(["echo clipboard item", "x".repeat(512)])(
    "accepts the same single-line clipboard item again after focus synchronization %#",
    (inserted) => {
      const { send, reset } = createInput();
      expect(send({ inserted })).toEqual([inserted]);
      reset();
      expect(send({ inserted })).toEqual([inserted]);
    },
  );

  it.each(["printf one\nprintf two", "printf one\rprintf two"])(
    "does not dispatch a raw multiline hidden-input paste %#",
    (inserted) => {
      const { send } = createInput();
      expect(send({ inserted })).toEqual([]);
    },
  );

  it("types Hangul when the keyboard rewrites an unmarked syllable in place", () => {
    const { send } = createInput();
    expect(send({ inserted: "ㅎ" })).toEqual(["ㅎ"]);
    expect(send({ removed: "ㅎ", inserted: "하" })).toEqual(["\x7f하"]);
    expect(send({ removed: "하", inserted: "한" })).toEqual(["\x7f한"]);
    expect(send({ inserted: "ㄱ" })).toEqual(["ㄱ"]);
    expect(send({ removed: "ㄱ", inserted: "그" })).toEqual(["\x7f그"]);
    expect(send({ removed: "그", inserted: "글" })).toEqual(["\x7f글"]);
  });

  it("moves a final consonant to the next syllable", () => {
    const { send } = createInput();
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(send({ removed: "안", inserted: "아니" })).toEqual(["\x7f아니"]);
  });

  it("uses a single rubout when Backspace decomposes a syllable", () => {
    const { send } = createInput();
    expect(send({ inserted: "한" })).toEqual(["한"]);
    expect(send({ kind: "delete", removed: "한", inserted: "하" })).toEqual(["\x7f하"]);
  });

  it("can still convert an unmarked Chinese reading after deleting an emoji", () => {
    const { send } = createInput();
    expect(send({ inserted: "😀" })).toEqual(["😀"]);
    expect(send({ kind: "delete", removed: "😀" })).toEqual(["\x7f"]);
    for (const inserted of "nihao") {
      expect(send({ inserted })).toEqual([inserted]);
    }
    expect(send({ removed: "nihao", inserted: "你好" })).toEqual(["\x7f".repeat(5) + "你好"]);
    expect(send({ removed: "你好", inserted: "拟好" })).toEqual(["\x7f\x7f拟好"]);
  });

  it("converts an unmarked Japanese reading in two steps", () => {
    const { send } = createInput();
    expect(send({ inserted: "nihongo" })).toEqual(["nihongo"]);
    expect(send({ removed: "nihongo", inserted: "にほんご" })).toEqual([
      "\x7f".repeat(7) + "にほんご",
    ]);
    expect(send({ removed: "にほんご", inserted: "日本語" })).toEqual([
      "\x7f".repeat(4) + "日本語",
    ]);
  });

  it("counts Unicode code points when replacing a supplementary Han character", () => {
    const { send } = createInput();
    expect(send({ inserted: "𠮷" })).toEqual(["𠮷"]);
    expect(send({ removed: "𠮷", inserted: "吉" })).toEqual(["\x7f吉"]);
  });

  it("swallows non-CJK edits and keeps sending independent appends", () => {
    const { send } = createInput();
    expect(send({ inserted: "teh" })).toEqual(["teh"]);
    expect(send({ removed: "eh", inserted: "he" })).toEqual([]);
    expect(send({ inserted: "!" })).toEqual(["!"]);
    expect(send({ kind: "delete", removed: "!" })).toEqual(["\x7f"]);
    expect(send({ removed: "the", inserted: "他们" })).toEqual([]);
    expect(send({ kind: "delete", removed: "e" })).toEqual([]);
  });

  it("keeps a swallowed trailing replacement from changing the terminal command", () => {
    const { send } = createInput();
    expect(send({ inserted: "ls -a" })).toEqual(["ls -a"]);
    expect(send({ removed: "a", inserted: "l" })).toEqual([]);
    expect(send({ kind: "return" })).toEqual(["\r"]);
  });

  it("protects desynced text even when Backspace empties the hidden input", () => {
    const { send } = createInput();
    expect(send({ inserted: "teh" })).toEqual(["teh"]);
    expect(send({ removed: "eh", inserted: "he" })).toEqual([]);
    for (const removed of ["e", "h", "t", ""]) {
      expect(send({ kind: "delete", removed })).toEqual([]);
    }
    expect(send({ inserted: "nihao" })).toEqual(["nihao"]);
    expect(send({ removed: "nihao", inserted: "你好" })).toEqual([]);
    expect(send({ kind: "return" })).toEqual(["\r"]);
    expect(send({ inserted: "nihao" })).toEqual(["nihao"]);
    expect(send({ removed: "nihao", inserted: "你好" })).toEqual(["\x7f".repeat(5) + "你好"]);
  });

  it("does not rub out transformed or queued data", () => {
    const { send } = createInput();
    expect(send({ inserted: "c", sentUnchanged: false })).toEqual(["c"]);
    expect(send({ removed: "c", inserted: "从" })).toEqual([]);
  });

  it("never rubs out a tab and the completion it may have triggered", () => {
    const { send } = createInput();
    expect(send({ inserted: "a" })).toEqual(["a"]);
    expect(send({ inserted: "\t" })).toEqual(["\t"]);
    expect(send({ inserted: "n" })).toEqual(["n"]);
    expect(send({ removed: "a\tn", inserted: "你" })).toEqual([]);
  });

  it.each(["\x00", "\x1b", "\x7f", "\u009b"])(
    "forwards a control-containing append but never converts or rewrites it %#",
    (control) => {
      const { send, reset } = createInput();
      const reading = "a" + control + "n";
      expect(send({ inserted: reading })).toEqual([reading]);
      expect(send({ removed: "n", inserted: "你" })).toEqual([]);
      reset();
      expect(send({ inserted: "n" })).toEqual(["n"]);
      expect(send({ removed: "n", inserted: "你" + control })).toEqual([]);
    },
  );

  it("still rewrites a fresh unmarked syllable after a control", () => {
    const { send } = createInput();
    expect(send({ inserted: "\t" })).toEqual(["\t"]);
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(send({ removed: "안", inserted: "아니" })).toEqual(["\x7f아니"]);
  });

  it("rejects a rewrite across an event gap, a replay, or an unrelated suffix", () => {
    const { send } = createInput();
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(send({ sequence: 3, removed: "안", inserted: "아니" })).toEqual([]);
    expect(send({ sequence: 2, inserted: "x" })).toEqual([]);
    expect(send({ kind: "reset" })).toEqual([]);
    expect(send({ inserted: "n" })).toEqual(["n"]);
    expect(send({ removed: "ni", inserted: "你" })).toEqual([]);
  });

  it("does not use an old suffix after losing focus or moving the cursor", () => {
    const { send, reset, allowAction } = createInput();
    expect(send({ inserted: "한" })).toEqual(["한"]);
    reset();
    expect(send({ sequence: 1, inserted: "한" })).toEqual([]);
    expect(send({ removed: "한", inserted: "하" })).toEqual([]);
    reset();
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(send({ kind: "invalidate" })).toEqual([]);
    expect(send({ removed: "안", inserted: "아니" })).toEqual([]);
    reset();
    expect(send({ inserted: "안" })).toEqual(["안"]);
    expect(allowAction("ArrowRight")).toBe(true);
    expect(send({ kind: "delete", removed: "안" })).toEqual(["\x7f"]);
  });

  it("identifies hardware arrows by code and keeps their modifiers", () => {
    // UIKit leaves key as a sentinel for Left/Right, so the code leads.
    expect(resolveHardwareTerminalKey({ key: "\uF702", code: "ArrowLeft" })).toBe("ArrowLeft");
    expect(resolveHardwareTerminalKey({ key: "ArrowUp", code: "" })).toBe("ArrowUp");
    expect(resolveHardwareTerminalKey({ key: "a", code: "KeyA" })).toBeNull();
    expect(resolveNativeTerminalKey("ArrowUp")).toBe("ArrowUp");
    expect(createNativeTerminalKeyEvent("ArrowDown", { shift: true, alt: true })).toEqual({
      key: "ArrowDown",
      ctrl: false,
      shift: true,
      alt: true,
      meta: false,
    });
  });

  it("keeps the hidden input from owning terminal long-press selection", () => {
    expect(TERMINAL_INPUT_HITBOX_SIZE).toBe(1);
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
});
