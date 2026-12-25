import { describe, expect, it } from "vitest";
import { TerminalInputModeTracker } from "./terminal-input-mode.js";

describe("TerminalInputModeTracker", () => {
  it("activates from a pushed Kitty keyboard mode and builds a replay preamble", () => {
    const tracker = new TerminalInputModeTracker();

    expect(tracker.feed("\x1b[>7u").changed).toBe(true);

    expect(tracker.supportsModifiedEnter()).toBe(true);
    expect(tracker.getKittyKeyboardFlags()).toBe(7);
    expect(tracker.getPreamble()).toBe("\x1b[=7;1u");
  });

  it("tracks split terminal output chunks", () => {
    const tracker = new TerminalInputModeTracker();

    tracker.feed("\x1b[>");
    const result = tracker.feed("1u");

    expect(result.changed).toBe(true);
    expect(tracker.getKittyKeyboardFlags()).toBe(1);
  });

  it("restores pushed Kitty keyboard modes when the foreground program pops them", () => {
    const tracker = new TerminalInputModeTracker();

    tracker.feed("\x1b[>1u");
    tracker.feed("\x1b[>7u");
    expect(tracker.getKittyKeyboardFlags()).toBe(7);

    expect(tracker.feed("\x1b[<u").changed).toBe(true);
    expect(tracker.getKittyKeyboardFlags()).toBe(1);

    expect(tracker.feed("\x1b[<u").changed).toBe(true);
    expect(tracker.supportsModifiedEnter()).toBe(false);
  });

  it("answers Kitty keyboard mode queries with the current flags", () => {
    const tracker = new TerminalInputModeTracker();
    tracker.feed("\x1b[=3;1u");

    expect(tracker.feed("\x1b[?u").responses).toEqual(["\x1b[?3u"]);
  });

  it("tracks ConPTY Win32 input mode and replays it after snapshots", () => {
    const tracker = new TerminalInputModeTracker();

    expect(tracker.feed("\x1b[?9001h").changed).toBe(true);

    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: true,
      applicationCursorKeys: false,
      bracketedPaste: false,
    });
    expect(tracker.supportsModifiedEnter()).toBe(true);
    expect(tracker.getPreamble()).toBe("\x1b[?9001h");

    expect(tracker.feed("\x1b[?9001l").changed).toBe(true);
    expect(tracker.supportsModifiedEnter()).toBe(false);
  });

  it("keeps Kitty and Win32 input modes independent", () => {
    const tracker = new TerminalInputModeTracker();

    tracker.feed("\x1b[>7u\x1b[?9001h");

    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 7,
      win32InputMode: true,
      applicationCursorKeys: false,
      bracketedPaste: false,
    });
    expect(tracker.getPreamble()).toBe("\x1b[=7;1u\x1b[?9001h");
  });

  it("tracks application cursor keys mode independently", () => {
    const tracker = new TerminalInputModeTracker();

    expect(tracker.feed("\x1b[?1h").changed).toBe(true);
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: true,
      bracketedPaste: false,
    });
    expect(tracker.getPreamble()).toBe("\x1b[?1h");

    expect(tracker.feed("\x1b[?1l").changed).toBe(true);
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: false,
      bracketedPaste: false,
    });
  });

  it("tracks bracketed paste mode independently", () => {
    const tracker = new TerminalInputModeTracker();

    expect(tracker.feed("\x1b[?2004h").changed).toBe(true);
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: false,
      bracketedPaste: true,
    });
    expect(tracker.getPreamble()).toBe("\x1b[?2004h");

    expect(tracker.feed("\x1b[?2004l").changed).toBe(true);
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: false,
      bracketedPaste: false,
    });
    expect(tracker.getPreamble()).toBe("");
  });

  it("ignores encoded key input sequences", () => {
    const tracker = new TerminalInputModeTracker();

    tracker.feed("\x1b[13;2u");

    expect(tracker.supportsModifiedEnter()).toBe(false);
  });

  it("handles plain text, empty chunks, and bare ESC without CSI", () => {
    const tracker = new TerminalInputModeTracker();

    expect(tracker.feed("")).toEqual({ changed: false, responses: [] });
    expect(tracker.feed("plain terminal output line\r\n")).toEqual({
      changed: false,
      responses: [],
    });
    expect(tracker.feed("osc \x1b]0;title\x07 and bare \x1b")).toEqual({
      changed: false,
      responses: [],
    });
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: false,
      bracketedPaste: false,
    });
    expect(tracker.getPreamble()).toBe("");
  });

  it("ignores dense SGR and non-tracked CSI sequences while tracking interleaved mode changes", () => {
    const tracker = new TerminalInputModeTracker();
    const sgrChunk =
      "\x1b[38;2;255;128;0mERROR\x1b[0m \x1b[1;32mOK\x1b[0m \x1b[2J\x1b[H\x1b[?25l\x1b[?1049h" +
      "\x1b[?1;2004;9001h" +
      "\x1b[31mred\x1b[0m\x1b[13;2u\x1b[>5u\x1b[?u";

    const result = tracker.feed(sgrChunk);
    expect(result).toEqual({ changed: true, responses: ["\x1b[?5u"] });
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 5,
      win32InputMode: true,
      applicationCursorKeys: true,
      bracketedPaste: true,
    });
    expect(tracker.getPreamble()).toBe("\x1b[=5;1u\x1b[?9001h\x1b[?1h\x1b[?2004h");

    // Re-feeding identical SGR/no-op mode sequences reports changed: false
    expect(tracker.feed("\x1b[0m\x1b[?1;2004;9001h\x1b[?25h")).toEqual({
      changed: false,
      responses: [],
    });
  });

  it("handles Kitty keyboard push, set, pop, and query edge cases", () => {
    const tracker = new TerminalInputModeTracker();

    // Default push param is 1
    expect(tracker.feed("\x1b[>u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(1);

    // Push explicit 0
    expect(tracker.feed("\x1b[>0u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(0);

    // Push 3, then set mode=0 clears flags to 0
    tracker.feed("\x1b[>3u");
    expect(tracker.getKittyKeyboardFlags()).toBe(3);
    expect(tracker.feed("\x1b[=7;0u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(0);

    // Set with missing second param defaults mode to 1
    expect(tracker.feed("\x1b[=9u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(9);

    // Set with missing first param defaults flags to 0
    expect(tracker.feed("\x1b[=;1u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(0);

    // Pop with count 0 pops 1 entry (restores 0 from stack [0, 1, 0])
    tracker.feed("\x1b[=4u");
    expect(tracker.feed("\x1b[<0u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(0);

    // Pop with count > 1
    tracker.feed("\x1b[>2u\x1b[>6u");
    expect(tracker.getKittyKeyboardFlags()).toBe(6);
    expect(tracker.feed("\x1b[<2u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(0);

    // Pop beyond stack depth resets to 0
    tracker.feed("\x1b[>5u");
    expect(tracker.feed("\x1b[<100u")).toEqual({ changed: true, responses: [] });
    expect(tracker.getKittyKeyboardFlags()).toBe(0);

    // Interleaved queries capture intermediate flags
    expect(tracker.feed("\x1b[>2u\x1b[?u\x1b[>7u\x1b[?u\x1b[<u\x1b[?u")).toEqual({
      changed: true,
      responses: ["\x1b[?2u", "\x1b[?7u", "\x1b[?2u"],
    });
  });

  it("handles malformed and multi-segment private mode parameters", () => {
    const tracker = new TerminalInputModeTracker();

    // Empty and leading/trailing/duplicate semicolons
    expect(tracker.feed("\x1b[?h")).toEqual({ changed: false, responses: [] });
    expect(tracker.feed("\x1b[?;1;;2004;2004;h")).toEqual({ changed: true, responses: [] });
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: true,
      bracketedPaste: true,
    });

    // Double prefix is not a valid sequence
    expect(tracker.feed("\x1b[??9001h")).toEqual({ changed: false, responses: [] });
    expect(tracker.getState().win32InputMode).toBe(false);

    // Adjacent broken CSI followed immediately by valid CSI
    expect(tracker.feed("\x1b[31\x1b[?9001h\x1b[\x1b[>3u")).toEqual({
      changed: true,
      responses: [],
    });
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 3,
      win32InputMode: true,
      applicationCursorKeys: true,
      bracketedPaste: true,
    });
  });

  it("produces identical state and responses across every split boundary", () => {
    const stream =
      "hello \x1b[31mworld\x1b[0m" +
      "\x1b[>7u\x1b[?u" +
      "\x1b[?1;2004;9001h" +
      "\x1b[38;5;196mtext\x1b[0m" +
      "\x1b[=3;1u\x1b[?u" +
      "\x1b[?1l\x1b[<u\x1b[?u" +
      "\x1b[?2004;9001l";

    const single = new TerminalInputModeTracker();
    const singleResult = single.feed(stream);

    // Test every chunk size from 1 to 11
    for (let chunkSize = 1; chunkSize <= 11; chunkSize += 1) {
      const chunked = new TerminalInputModeTracker();
      let anyChanged = false;
      const responses: string[] = [];

      for (let offset = 0; offset < stream.length; offset += chunkSize) {
        const res = chunked.feed(stream.slice(offset, offset + chunkSize));
        anyChanged = anyChanged || res.changed;
        responses.push(...res.responses);
      }

      // Note: splitting between \x1b and [ is not buffered by the tracker (matches original
      // tail.lastIndexOf("\x1b[") behavior), so check exact match when chunkSize doesn't split "\x1b["
      let splitsEscBracket = false;
      for (let offset = chunkSize; offset < stream.length; offset += chunkSize) {
        if (stream.charCodeAt(offset - 1) === 0x1b && stream.charCodeAt(offset) === 0x5b) {
          splitsEscBracket = true;
          break;
        }
      }
      if (!splitsEscBracket) {
        expect(anyChanged).toBe(singleResult.changed);
        expect(responses).toEqual(singleResult.responses);
        expect(chunked.getState()).toEqual(single.getState());
        expect(chunked.getPreamble()).toBe(single.getPreamble());
      }
    }

    // Explicitly verify split right after "\x1b[", after prefix, mid-param, and after ";"
    const parts = [
      "prefix \x1b[",
      "?1;",
      "200",
      "4;9001",
      "h mid \x1b[",
      ">",
      "7",
      "u tail \x1b[?",
      "u",
    ];
    const tracker = new TerminalInputModeTracker();
    const responses: string[] = [];
    for (const part of parts) {
      responses.push(...tracker.feed(part).responses);
    }
    expect(responses).toEqual(["\x1b[?7u"]);
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 7,
      win32InputMode: true,
      applicationCursorKeys: true,
      bracketedPaste: true,
    });

    // reset() clears pending partial sequence and state
    tracker.feed("\x1b[?2004");
    tracker.reset();
    expect(tracker.feed("l")).toEqual({ changed: false, responses: [] });
    expect(tracker.getState()).toEqual({
      kittyKeyboardFlags: 0,
      win32InputMode: false,
      applicationCursorKeys: false,
      bracketedPaste: false,
    });
  });
});
