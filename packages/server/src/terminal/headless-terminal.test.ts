import { describe, expect, it } from "vitest";
import { TerminalActivityTracker } from "./activity/terminal-activity-tracker.js";
import { createHeadlessTerminalEmulator, type TerminalProgramStatus } from "./headless-terminal.js";
import { resolveTerminalPalette } from "./terminal-palette.js";
import { cursorColAfter } from "./test-utils/emulator-cursor.js";

const EMOJI_ROW = "A😀👍❤️👋🏽🇰🇷👨‍👩‍👧B";
// A, six two-column emoji clusters, B.
const EMOJI_ROW_END_COL = 1 + 6 * 2 + 1;

const TEST_DARK_PALETTE = resolveTerminalPalette({
  foreground: "#e6e6e6",
  background: "#0b0b0b",
  cursor: "#e6e6e6",
})!;

async function createEmulator(
  replies: string[] = [],
  extras: {
    palette?: ReturnType<typeof resolveTerminalPalette>;
    programStatuses?: TerminalProgramStatus[];
    onPromptStart?: () => void;
    onCommandFinished?: (info: { exitCode: number | null }) => void;
  } = {},
) {
  return createHeadlessTerminalEmulator({
    rows: 4,
    cols: 20,
    palette: "palette" in extras ? extras.palette : TEST_DARK_PALETTE,
    callbacks: {
      onWritePty: (data) => replies.push(data),
      onTitleChange: () => {},
      onCommandFinished: extras.onCommandFinished ?? (() => {}),
      onPromptStart: extras.onPromptStart ?? (() => {}),
      onProgramStatus: (status) => extras.programStatuses?.push(status),
    },
  });
}

describe("createHeadlessTerminalEmulator", () => {
  it("gives each emoji cluster one two-column cell", async () => {
    expect(await cursorColAfter(EMOJI_ROW)).toBe(EMOJI_ROW_END_COL);
  });

  it("keeps ASCII and CJK widths", async () => {
    expect(await cursorColAfter("ABC")).toBe(3);
    expect(await cursorColAfter("中文")).toBe(4);
  });

  it("answers a private DECXCPR cursor query with the page number", async () => {
    const replies: string[] = [];
    const terminal = await createEmulator(replies);
    try {
      terminal.write("\x1b[?6n");

      expect(replies).toEqual(["\x1b[?1;1;1R"]);
    } finally {
      terminal.dispose();
    }
  });

  it("answers a Kitty keyboard query exactly once", async () => {
    const replies: string[] = [];
    const terminal = await createEmulator(replies);
    try {
      terminal.write("\x1b[>1u\x1b[?u");

      expect(replies).toEqual(["\x1b[?1u"]);
    } finally {
      terminal.dispose();
    }
  });

  it.each([
    ["OSC 4", "\x1b]4;1;?\x07"],
    ["OSC 4 terminated by ST", "\x1b]4;1;?\x1b\\"],
    ["OSC 21", "\x1b]21;foreground=?\x07"],
    ["XTVERSION", "\x1b[>q"],
  ])("sends no reply to an %s query", async (_name, query) => {
    const replies: string[] = [];
    const terminal = await createEmulator(replies);
    try {
      // The status report answers last, so anything the query replied with is already in.
      terminal.write(`${query}\x1b[5n`);

      expect(replies).toEqual(["\x1b[0n"]);
    } finally {
      terminal.dispose();
    }
  });

  it.each([10, 11, 12])(
    "ends the OSC %i color reply with ST for a BEL-terminated query",
    async (code) => {
      const replies: string[] = [];
      const terminal = await createEmulator(replies);
      try {
        terminal.write(`\x1b]${code};?\x07`);

        expect(replies).toHaveLength(1);
        expect(replies[0]).toMatch(new RegExp(`^\\x1b\\]${code};rgb:[0-9a-f/]+\\x1b\\\\$`));
      } finally {
        terminal.dispose();
      }
    },
  );

  it("reports the input modes the program enabled for replay", async () => {
    const terminal = await createEmulator();
    try {
      expect(terminal.getInputModePreamble()).toBe("");

      terminal.write("\x1b[>1u");

      expect(terminal.getInputModePreamble()).toBe("\x1b[=1;1u");
    } finally {
      terminal.dispose();
    }
  });

  it("captures the requested rows, padding blank trailing rows", async () => {
    const terminal = await createEmulator();
    try {
      terminal.write("one\r\ntwo   \r\n");

      expect(terminal.captureLines()).toEqual({ lines: ["one", "two", "", ""], totalLines: 4 });
      expect(terminal.captureLines({ start: -3, end: 99 }).lines).toEqual(["two", "", ""]);
      expect(terminal.captureLines({ start: 2, end: 1 }).lines).toEqual([]);
    } finally {
      terminal.dispose();
    }
  });

  it("returns the last logical output lines without blank lines around them", async () => {
    const terminal = await createEmulator();
    try {
      const wrapped = "x".repeat(25);
      terminal.write(`\r\n\r\nfirst\r\n${wrapped}\r\nlast\r\n\r\n`);

      expect(terminal.extractLastOutputLines(2)).toEqual([wrapped, "last"]);
      expect(terminal.extractLastOutputLines(10)).toEqual(["first", wrapped, "last"]);
    } finally {
      terminal.dispose();
    }
  });

  it("stays silent on OSC 10/11/12 and DSR 996 when created without a palette, then reports once setPalette runs", async () => {
    const replies: string[] = [];
    const terminal = await createEmulator(replies, { palette: undefined });
    try {
      terminal.write("\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07\x1b[?996n\x1b[5n");
      expect(replies).toEqual(["\x1b[0n"]);

      terminal.write("\x1b[?2031h");
      const light = resolveTerminalPalette({ background: "#ffffff", foreground: "#1a1a1e" })!;
      expect(terminal.setPalette(light)).toEqual({ report: "\x1b[?997;2n" });

      replies.length = 0;
      terminal.write("\x1b]11;?\x07\x1b[?996n");
      expect(replies).toEqual(["\x1b]11;rgb:ffff/ffff/ffff\x1b\\", "\x1b[?997;2n"]);
    } finally {
      terminal.dispose();
    }
  });

  it("reports a color scheme change only while the program asked for reports", async () => {
    const terminal = await createEmulator();
    try {
      const light = resolveTerminalPalette({ background: "#ffffff", foreground: "#000000" })!;
      const dark = TEST_DARK_PALETTE;

      expect(terminal.setPalette(light)).toEqual({});
      terminal.write("\x1b[?2031h");

      expect(terminal.setPalette(dark)).toEqual({ report: "\x1b[?997;1n" });
      expect(terminal.setPalette(dark)).toEqual({});
      terminal.write("\x1b[?2031l");
      expect(terminal.setPalette(light)).toEqual({});
    } finally {
      terminal.dispose();
    }
  });

  it("passes OSC 7501 query replies through toPaseoReply and forwards status events", async () => {
    const replies: string[] = [];
    const programStatuses: TerminalProgramStatus[] = [];
    const terminal = await createEmulator(replies, { programStatuses });
    try {
      terminal.write(
        "\x1b]7501;?\x1b\\" +
          "\x1b]7501;state=working:app=claude-code\x1b\\" +
          "\x1b]7501;state=blocked:kind=permission:id=sub/1\x1b\\",
      );

      expect(replies).toEqual([
        "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
      ]);
      expect(programStatuses).toEqual([
        { id: "", state: "working" },
        { id: "sub/1", state: "blocked" },
      ]);
    } finally {
      terminal.dispose();
    }
  });

  it("fires onPromptStart for OSC 633;A and ignores OSC 133;A", async () => {
    let prompts = 0;
    const finished: Array<number | null> = [];
    const terminal = await createEmulator([], {
      onPromptStart: () => {
        prompts += 1;
      },
      onCommandFinished: (info) => finished.push(info.exitCode),
    });
    try {
      terminal.write("\x1b]633;C\x07\x1b]133;A\x07");
      expect(prompts).toBe(0);
      expect(finished).toEqual([]);

      terminal.write("\x1b]633;D;0\x07\x1b]633;A\x07");
      expect(finished).toEqual([0]);
      expect(prompts).toBe(1);
    } finally {
      terminal.dispose();
    }
  });
});

describe("retained history", () => {
  async function retainedAfterPrinting(lines: number): Promise<number> {
    const terminal = await createEmulator();
    try {
      terminal.write("line\r\n".repeat(lines));
      return terminal.getRetainedHistoryLines();
    } finally {
      terminal.dispose();
    }
  }

  // libghostty-vt drops history a page at a time, so a full history keeps a little under the limit.
  it("keeps a page-pruned history just under the scrollback limit", async () => {
    const retained = await retainedAfterPrinting(12_050);

    expect(retained).toBeGreaterThanOrEqual(9_500);
    expect(retained).toBeLessThanOrEqual(10_000);
  });

  it("prunes nothing before the limit", async () => {
    expect(await retainedAfterPrinting(3_000)).toBe(2_997);
  });
});

describe("recovery after a WASM trap", () => {
  it("replays no input modes from the screen it lost and clears program status", async () => {
    const programStatuses: TerminalProgramStatus[] = [];
    const terminal = await createHeadlessTerminalEmulator({
      rows: 4,
      cols: 20,
      palette: resolveTerminalPalette(undefined),
      callbacks: {
        onWritePty: () => {
          throw new WebAssembly.RuntimeError("unreachable");
        },
        onTitleChange: () => {},
        onCommandFinished: () => {},
        onPromptStart: () => {},
        onProgramStatus: (status) => programStatuses.push(status),
      },
    });
    try {
      terminal.write("\x1b[>1u\x1b]7501;state=working:app=x\x1b\\");
      expect(terminal.getInputModePreamble()).toBe("\x1b[=1;1u");

      // The reply to this query traps; the Kitty flags and program status go with the old screen.
      terminal.write("\x1b[5n\x1b[>2u");

      expect(terminal.getInputModePreamble()).toBe("");
      expect(programStatuses.at(-1)).toEqual({ id: "", state: "clear" });
    } finally {
      terminal.dispose();
    }
  });
});

describe("OSC 7501 recorded agent replays", () => {
  const osc7501 = (body: string) => `\x1b]7501;${body}\x1b\\`;
  const EXPECTED_QUERY_REPLY =
    "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

  // Sanitized minimal streams matching the 8 captured live agent sessions.
  const fixtures = [
    {
      name: "claude-turn",
      stream: [
        osc7501("?"),
        osc7501("state=idle:app=claude-code"),
        osc7501("state=working:app=claude-code"),
        osc7501("state=done:app=claude-code"),
        osc7501("state=working:app=claude-code"),
        osc7501("state=idle:app=claude-code"),
        osc7501("state=clear"),
      ],
      expectedQueryReplies: 1,
      expectedTransitions: [
        { state: "idle", attentionReason: null },
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "finished" },
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "finished" },
        { state: null, attentionReason: null },
      ],
    },
    {
      name: "claude-perm",
      stream: [
        osc7501("?"),
        osc7501("state=idle:app=claude-code"),
        osc7501("state=working:app=claude-code"),
        osc7501(
          "state=blocked:app=claude-code:kind=permission:msg=YXBwcm92ZSBCYXNoOiB0b3VjaCBwcm9iZS50eHQ=",
        ),
        osc7501("state=idle:app=claude-code"),
        osc7501("state=clear"),
      ],
      expectedQueryReplies: 1,
      expectedTransitions: [
        { state: "idle", attentionReason: null },
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "needs_input" },
        { state: "idle", attentionReason: null },
        { state: null, attentionReason: null },
      ],
    },
    {
      name: "codex-turn2",
      stream: [
        osc7501("state=idle:app=codex"),
        osc7501("state=working:app=codex"),
        osc7501("state=done:app=codex"),
        osc7501("state=idle:app=codex"),
        osc7501("state=clear"),
      ],
      expectedQueryReplies: 0,
      expectedTransitions: [
        { state: "idle", attentionReason: null },
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "finished" },
        { state: null, attentionReason: null },
      ],
    },
    {
      name: "codex-perm",
      stream: [
        osc7501("state=idle:app=codex"),
        osc7501("state=working:app=codex"),
        osc7501("state=blocked:app=codex:kind=permission"),
        osc7501("state=working:app=codex"),
        osc7501("state=idle:app=codex"),
        osc7501("state=clear"),
      ],
      expectedQueryReplies: 0,
      expectedTransitions: [
        { state: "idle", attentionReason: null },
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "needs_input" },
        { state: "working", attentionReason: null },
        { state: "idle", attentionReason: "finished" },
        { state: null, attentionReason: null },
      ],
    },
    {
      name: "pi-idle",
      stream: [osc7501("?"), osc7501("state=idle:app=pi"), osc7501("state=clear")],
      expectedQueryReplies: 1,
      expectedTransitions: [
        { state: "idle", attentionReason: null },
        { state: null, attentionReason: null },
      ],
    },
    {
      name: "copilot-idle",
      stream: [osc7501("state=idle:app=copilot")],
      expectedQueryReplies: 0,
      expectedTransitions: [{ state: "idle", attentionReason: null }],
    },
    {
      name: "agy-idle",
      stream: [
        osc7501("?"),
        osc7501("state=blocked:kind=permission:app=antigravity:msg=VHJ1c3QgdGhpcyBmb2xkZXI/"),
      ],
      expectedQueryReplies: 1,
      expectedTransitions: [{ state: "idle", attentionReason: "needs_input" }],
    },
    {
      name: "grok-idle",
      stream: [osc7501("?"), osc7501("state=blocked:kind=auth:app=grok:msg=U2lnbiBpbiB0byBHcm9r")],
      expectedQueryReplies: 1,
      expectedTransitions: [{ state: "idle", attentionReason: "needs_input" }],
    },
  ];

  it.each(fixtures)(
    "replays $name through headless emulator and activity tracker",
    async ({ stream, expectedQueryReplies, expectedTransitions }) => {
      const replies: string[] = [];
      const tracker = new TerminalActivityTracker();
      const transitions: Array<{ state: string | null; attentionReason: string | null }> = [];
      tracker.onChange((snapshot) => {
        transitions.push({ state: snapshot.state, attentionReason: snapshot.attentionReason });
      });

      const terminal = await createHeadlessTerminalEmulator({
        rows: 24,
        cols: 80,
        palette: resolveTerminalPalette(undefined),
        callbacks: {
          onWritePty: (data) => replies.push(data),
          onTitleChange: () => {},
          onCommandFinished: () => tracker.clear(),
          onPromptStart: () => tracker.clear(),
          onProgramStatus: (status) => tracker.applyProgramStatus(status),
        },
      });
      try {
        for (const chunk of stream) {
          terminal.write(chunk);
        }

        const queryReplies = replies.filter((reply) => reply === EXPECTED_QUERY_REPLY);
        expect(queryReplies).toHaveLength(expectedQueryReplies);
        expect(transitions).toEqual(expectedTransitions);
      } finally {
        tracker.dispose();
        terminal.dispose();
      }
    },
  );
});
