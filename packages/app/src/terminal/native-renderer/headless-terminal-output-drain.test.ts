import { createTerminalResizePolicy, updateTerminalResizePolicy } from "./terminal-resize-policy";
import { describe, expect, test } from "vitest";

import {
  createNativeHeadlessTerminal,
  type TerminalViewportState,
} from "./headless-terminal-state";
import { createNativeTerminalBenchmarkPayload } from "./native-terminal-benchmark-payload";
import {
  createNativeTerminalOutputDrain,
  NATIVE_TERMINAL_PARSE_CHUNK_CHARS,
} from "./headless-terminal-output-drain";
import { createNativeTerminalScreenModel, type TerminalScreenState } from "./terminal-screen-model";
import { Terminal as ReplaySource } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";

const ROWS = 12;
const COLS = 80;

function rowText(row: TerminalViewportState["grid"][number]): string {
  return row
    .map((cell) => cell.char)
    .join("")
    .trimEnd();
}

function expectedBenchmarkLine(index: number): string {
  const label = `line ${index.toString().padStart(6, "0")} `;
  const body = "abcdefghijklmnopqrstuvwxyz0123456789 ".repeat(4);
  return (label + body).slice(0, COLS - 1);
}

function createFrameRecorder() {
  const frames: Array<() => void> = [];
  return {
    frames,
    scheduleFrame: (callback: () => void) => {
      frames.push(callback);
      return frames.length;
    },
    cancelFrame: () => {},
  };
}

async function runScheduledWork(input: {
  callbacks: Array<() => void>;
  flush: Promise<void>;
}): Promise<void> {
  while (input.callbacks.length > 0) {
    input.callbacks.shift()?.();
    await Promise.resolve();
  }
  await input.flush;
}

async function benchmarkSnapshot(lineCount: number) {
  return {
    rows: ROWS,
    cols: COLS,
    data: new TextEncoder().encode(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount, cols: COLS }),
    ),
  };
}

function createScreenRestorer(
  terminal: ReturnType<typeof createNativeHeadlessTerminal>,
  model: ReturnType<typeof createNativeTerminalScreenModel>,
) {
  const frameRecorder = createFrameRecorder();
  let screen: TerminalScreenState | null = null;
  const drain = createNativeTerminalOutputDrain({
    restoreSize: () => {},
    write: (chunk) => terminal.write(chunk),
    reset: () => terminal.reset(),
    getViewportState: () => {
      screen = model.sync({ visibleRows: ROWS });
      return screen.viewport;
    },
    onPaint: () => {},
    scheduleFrame: frameRecorder.scheduleFrame,
    cancelFrame: frameRecorder.cancelFrame,
  });

  return {
    async restore(snapshot: Awaited<ReturnType<typeof benchmarkSnapshot>>) {
      drain.replay({ type: "begin", rows: snapshot.rows, cols: snapshot.cols });
      drain.replay({
        type: "data",
        data: snapshot.data,
      });
      drain.replay({ type: "end" });
      await drain.flush();
      frameRecorder.frames[0]?.();
      return screen;
    },
  };
}

describe("native terminal output drain", () => {
  test("drains large bursts without waiting one frame per 2KB parse slice", async () => {
    const writes: string[] = [];
    const parseSamples: Array<{ parsedChars: number; queuedChars: number }> = [];
    const frameRecorder = createFrameRecorder();
    const payload = "x".repeat(NATIVE_TERMINAL_PARSE_CHUNK_CHARS * 2);
    const drain = createNativeTerminalOutputDrain({
      restoreSize: () => {},
      write: async (chunk) => {
        writes.push(chunk);
      },
      reset: () => {},
      getViewportState: () => ({
        rows: 1,
        cols: 1,
        firstRow: 0,
        oldestRow: 0,
        newestRow: 0,
        grid: [[{ char: "x" }]],
        cursor: { row: 0, col: 1 },
      }),
      onPaint: () => {},
      onParse: (sample) => parseSamples.push(sample),
      scheduleFrame: frameRecorder.scheduleFrame,
      cancelFrame: frameRecorder.cancelFrame,
    });

    drain.enqueueText(payload);
    await drain.flush();

    expect(writes.map((write) => write.length)).toEqual([
      NATIVE_TERMINAL_PARSE_CHUNK_CHARS,
      NATIVE_TERMINAL_PARSE_CHUNK_CHARS,
    ]);
    expect(writes.join("")).toBe(payload);
    expect(
      parseSamples.map(({ parsedChars, queuedChars }) => ({ parsedChars, queuedChars })),
    ).toEqual([
      {
        parsedChars: NATIVE_TERMINAL_PARSE_CHUNK_CHARS,
        queuedChars: NATIVE_TERMINAL_PARSE_CHUNK_CHARS,
      },
      { parsedChars: NATIVE_TERMINAL_PARSE_CHUNK_CHARS, queuedChars: 0 },
    ]);
    expect(frameRecorder.frames).toHaveLength(1);
  });

  test("paints the final bottom viewport after a high-output byte burst", async () => {
    const terminal = createNativeHeadlessTerminal({
      rows: ROWS,
      cols: COLS,
      scrollbackLines: 1000,
    });
    const paintedStates: TerminalViewportState[] = [];
    const frameRecorder = createFrameRecorder();
    const drain = createNativeTerminalOutputDrain({
      restoreSize: () => {},
      write: (chunk) => terminal.write(chunk),
      reset: () => terminal.reset(),
      getViewportState: () => terminal.getViewportState(),
      onPaint: (state) => paintedStates.push(state),
      scheduleFrame: frameRecorder.scheduleFrame,
      cancelFrame: frameRecorder.cancelFrame,
    });

    drain.enqueueText(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 250, cols: COLS }),
    );
    await drain.flush();
    frameRecorder.frames[0]?.();

    expect(
      paintedStates.map((state) => ({
        cursor: state.cursor,
        bottomRows: state.grid.slice(-2).map(rowText),
      })),
    ).toEqual([
      {
        cursor: { row: ROWS - 1, col: 0 },
        bottomRows: [expectedBenchmarkLine(249), ""],
      },
    ]);
  });

  test("restores replace old terminal state and discard stale queued output", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 4, cols: 32, scrollbackLines: 100 });
    const scheduledWork: Array<() => void> = [];
    const frameRecorder = createFrameRecorder();
    const drain = createNativeTerminalOutputDrain({
      restoreSize: () => {},
      write: (chunk) => terminal.write(chunk),
      reset: () => terminal.reset(),
      getViewportState: () => terminal.getViewportState(),
      onPaint: () => {},
      scheduleWork: (callback) => scheduledWork.push(callback),
      scheduleFrame: frameRecorder.scheduleFrame,
      cancelFrame: frameRecorder.cancelFrame,
    });
    const restoredCursor = { row: 1, col: "restored-two".length };
    const replay = new TextEncoder().encode("restored-one\r\nrestored-two");

    await terminal.write("old-one\r\nold-two\r\nold-three\r\n");
    drain.enqueueText("stale-queued\r\n");
    drain.replay({ type: "begin" });
    drain.replay({
      type: "data",
      data: replay,
    });
    drain.replay({ type: "end" });
    await runScheduledWork({ callbacks: scheduledWork, flush: drain.flush() });

    const state = terminal.getViewportState();
    expect(state.grid.map(rowText)).toEqual(["restored-one", "restored-two", "", ""]);
    expect(state.cursor).toEqual(restoredCursor);
  });

  test("snapshot restore preserves a scrolled viewport anchor while replacing terminal state", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: ROWS, cols: COLS, scrollbackLines: 100 });
    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 30, cols: COLS }),
    );
    const model = createNativeTerminalScreenModel({ terminal });
    const before = model.scrollUp({ rows: 5, visibleRows: ROWS });
    const beforeTopRow = rowText(before.viewport.grid[0] ?? []);

    const screen = await createScreenRestorer(terminal, model).restore(await benchmarkSnapshot(35));

    expect({
      paintedMode: screen?.scroll.mode,
      paintedTopRow: rowText(screen?.viewport.grid[0] ?? []),
      beforeTopRow,
      restoredBottomRows: terminal.getViewportState().grid.slice(-2).map(rowText),
    }).toEqual({
      paintedMode: "scrolled",
      paintedTopRow: beforeTopRow,
      beforeTopRow,
      restoredBottomRows: [expectedBenchmarkLine(34), ""],
    });
  });

  test("snapshot restore keeps a following viewport at the new bottom", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: ROWS, cols: COLS, scrollbackLines: 100 });
    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 10, cols: COLS }),
    );
    const model = createNativeTerminalScreenModel({ terminal });
    model.sync({ visibleRows: ROWS });

    const screen = await createScreenRestorer(terminal, model).restore(await benchmarkSnapshot(20));
    const paintedRows = screen?.viewport.grid.map(rowText).filter((line) => line.length > 0) ?? [];

    expect({ paintedMode: screen?.scroll.mode, bottomRows: paintedRows.slice(-2) }).toEqual({
      paintedMode: "following",
      bottomRows: [expectedBenchmarkLine(18), expectedBenchmarkLine(19)],
    });
  });
});

test("keeps the last picture until a replay is fully parsed", async () => {
  const terminal = createNativeHeadlessTerminal({ rows: 4, cols: 40, scrollbackLines: 100 });
  const painted: string[] = [];
  let replayEnded = false;
  const drain = createNativeTerminalOutputDrain({
    restoreSize: () => {
      replayEnded = true;
    },
    write: (text) => terminal.write(text),
    reset: () => terminal.reset(),
    getViewportState: () => terminal.getViewportState(),
    onPaint: (state) =>
      painted.push(replayEnded ? state.grid.map(rowText).join("\n") : "too early"),
    chunkChars: 8,
    scheduleFrame: (paint) => {
      queueMicrotask(paint);
      return 0;
    },
  });
  try {
    drain.replay({ type: "begin" });
    drain.replay({ type: "data", data: new TextEncoder().encode("restored-one\r\nrestored-two") });
    drain.replay({ type: "end" });
    await drain.flush();
    await Promise.resolve();
    expect(painted).toEqual(["restored-one\nrestored-two\n\n"]);
  } finally {
    drain.dispose();
    terminal.dispose();
  }
});

test("replays split Unicode and ANSI with one reset then live output", async () => {
  const terminal = createNativeHeadlessTerminal({ rows: 4, cols: 40, scrollbackLines: 1000 });
  let resets = 0;
  const drain = createNativeTerminalOutputDrain({
    restoreSize: () => {},
    write: (text) => terminal.write(text),
    reset: (size) => {
      resets++;
      if (size) terminal.resize(size);
      terminal.reset();
    },
    getViewportState: () => terminal.getViewportState(),
    onPaint: () => {},
  });
  try {
    drain.replay({ type: "begin", rows: 4, cols: 40, retainedHistoryLines: 400 });
    const bytes = new TextEncoder().encode("\x1b[31m界🙂 replay\x1b[0m\r\n");
    for (let i = 0; i < bytes.length; i++)
      drain.replay({ type: "data", data: bytes.subarray(i, i + 1) });
    drain.replay({ type: "end" });
    drain.enqueueText("live");
    await drain.flush();
    expect(resets).toBe(1);
    expect(
      terminal
        .getBufferWindow({ startRow: 0, rowCount: 4 })
        .rows.map((row) =>
          row
            .filter((cell) => cell.width !== 0)
            .map((cell) => cell.char)
            .join(""),
        )
        .join("\n"),
    ).toContain("界🙂 replay");
    expect(
      terminal
        .getBufferWindow({ startRow: 0, rowCount: 4 })
        .rows.map((row) =>
          row
            .filter((cell) => cell.width !== 0)
            .map((cell) => cell.char)
            .join(""),
        )
        .join("\n"),
    ).toContain("live");
  } finally {
    drain.dispose();
    terminal.dispose();
  }
});

test("an empty replacement replay resets after an in-flight write finishes", async () => {
  let finish!: () => void;
  let started!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let resets = 0;
  const drain = createNativeTerminalOutputDrain({
    restoreSize: () => {},
    write: async () => {
      started();
      await blocked;
    },
    reset: () => {
      resets++;
    },
    getViewportState: () => null,
    onPaint: () => {},
  });
  try {
    drain.enqueueText("old terminal");
    await writing;
    drain.replay({ type: "begin" });
    drain.replay({ type: "end" });
    finish();
    await drain.flush();
    expect(resets).toBe(1);
    expect(drain.getQueuedChars()).toBe(0);
  } finally {
    finish();
    drain.dispose();
  }
});

test("replay geometry returns to measured layout before live writes and unchanged-layout focus", async () => {
  const measured = { rows: 24, cols: 40 };
  const terminal = createNativeHeadlessTerminal({ ...measured, scrollbackLines: 1000 });
  const policy = createTerminalResizePolicy(measured);
  const sizes: number[] = [];
  const drain = createNativeTerminalOutputDrain({
    write: async (text) => {
      sizes.push(terminal.getViewportState().cols);
      await terminal.write(text);
    },
    reset: (size) => {
      if (size) terminal.resize(size);
      terminal.reset();
    },
    restoreSize: () => terminal.resize(measured),
    getViewportState: () => terminal.getViewportState(),
    onPaint: () => {},
  });
  try {
    drain.replay({ type: "begin", rows: 30, cols: 120 });
    drain.replay({ type: "data", data: new TextEncoder().encode("x".repeat(100) + "\r\n") });
    drain.replay({ type: "end" });
    drain.enqueueText("LIVE-" + "y".repeat(60));
    await drain.flush();
    expect(sizes).toEqual([120, 40]);
    const focus = updateTerminalResizePolicy(policy, {
      source: "claim",
      size: measured,
      claimToken: 1,
    });
    expect(focus.measuredSizeChanged).toBe(false);
    expect(focus.resizeClaim).toMatchObject(measured);
    expect(terminal.getViewportState()).toMatchObject(measured);
    expect(terminal.getBufferBounds().cols).toBe(40);
    const lines = terminal
      .getViewportState()
      .grid.map((row) =>
        row
          .map((cell) => cell.char)
          .join("")
          .trimEnd(),
      )
      .join("\n");
    expect(lines).toContain("LIVE-" + "y".repeat(35) + "\n" + "y".repeat(25));
  } finally {
    drain.dispose();
    terminal.dispose();
  }
});

test.each(["clear", "replacement", "dispose"] as const)(
  "cancels queued replay geometry on %s",
  async (action) => {
    const local = { rows: 24, cols: 40 };
    const terminal = createNativeHeadlessTerminal({ ...local, scrollbackLines: 1000 });
    let finish!: () => void;
    const block = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started!: () => void;
    const writing = new Promise<void>((resolve) => {
      started = resolve;
    });
    let first = true;
    let restores = 0;
    const drain = createNativeTerminalOutputDrain({
      restoreSize: () => {
        restores++;
        terminal.resize(local);
      },
      reset: (size) => {
        if (size) terminal.resize(size);
        terminal.reset();
      },
      write: async (text) => {
        await terminal.write(text);
        if (first) {
          first = false;
          started();
          await block;
        }
      },
      getViewportState: () => terminal.getViewportState(),
      onPaint: () => {},
    });
    try {
      drain.replay({ type: "begin", rows: 30, cols: 120 });
      drain.replay({ type: "data", data: new TextEncoder().encode("old") });
      await writing;
      local.cols = 60;
      drain.resize();
      expect(terminal.getViewportState().cols).toBe(120);
      drain.replay({ type: "end" });
      if (action === "clear") drain.clear();
      else if (action === "dispose") {
        drain.dispose();
        drain.clear();
      } else {
        drain.replay({ type: "begin", rows: 20, cols: 80 });
        drain.replay({ type: "data", data: new TextEncoder().encode("new") });
        drain.replay({ type: "end" });
      }
      finish();
      await drain.flush();
      expect(restores).toBe(action === "dispose" ? 0 : 1);
      if (action !== "dispose") expect(terminal.getViewportState()).toMatchObject(local);
    } finally {
      finish();
      drain.dispose();
      terminal.dispose();
    }
  },
);

test("holds captured geometry across mid-replay measurement changes", async () => {
  const source = new ReplaySource({ rows: 4, cols: 8, scrollback: 100, allowProposedApi: true });
  const serializer = new SerializeAddon();
  source.loadAddon(serializer);
  await new Promise<void>((resolve) =>
    source.write("ABCDEFGH\r\n12345678\r\nabcdefgh\r\nxyz\x1b[2;8H", resolve),
  );
  const ansi = new TextEncoder().encode(serializer.serialize());
  const terminal = createNativeHeadlessTerminal({ rows: 4, cols: 8, scrollbackLines: 100 });
  const expected = createNativeHeadlessTerminal({ rows: 4, cols: 8, scrollbackLines: 100 });
  await expected.write(new TextDecoder().decode(ansi));
  expected.resize({ rows: 4, cols: 4 });
  let measured = { rows: 4, cols: 8 };
  const drain = createNativeTerminalOutputDrain({
    write: (chunk) => terminal.write(chunk),
    reset: (size) => {
      if (size) terminal.resize(size);
      terminal.reset();
    },
    restoreSize: () => terminal.resize(measured),
    getViewportState: () => terminal.getViewportState(),
    onPaint: () => {},
  });
  try {
    drain.replay({ type: "begin", rows: 4, cols: 8 });
    await drain.flush();
    measured = { rows: 4, cols: 4 };
    drain.resize();
    drain.replay({ type: "data", data: ansi });
    drain.replay({ type: "end" });
    await drain.flush();
    expect(terminal.getViewportState()).toEqual(expected.getViewportState());
    const actualBounds = terminal.getBufferBounds();
    const expectedBounds = expected.getBufferBounds();
    expect(
      terminal.getBufferWindow({
        startRow: actualBounds.oldestRow,
        rowCount: actualBounds.newestRow - actualBounds.oldestRow + 1,
      }),
    ).toEqual(
      expected.getBufferWindow({
        startRow: expectedBounds.oldestRow,
        rowCount: expectedBounds.newestRow - expectedBounds.oldestRow + 1,
      }),
    );
  } finally {
    drain.dispose();
    terminal.dispose();
    expected.dispose();
  }
});

test("resolves replay end only after the replacement frame paints", async () => {
  const frameRecorder = createFrameRecorder();
  const terminal = createNativeHeadlessTerminal({ rows: 4, cols: 20, scrollbackLines: 100 });
  const painted: string[] = [];
  const drain = createNativeTerminalOutputDrain({
    write: (chunk) => terminal.write(chunk),
    reset: () => terminal.reset(),
    restoreSize: () => {},
    getViewportState: () => terminal.getViewportState(),
    onPaint: (state) => painted.push(rowText(state.grid[0]!)),
    scheduleFrame: frameRecorder.scheduleFrame,
    cancelFrame: frameRecorder.cancelFrame,
  });
  try {
    let result: string | undefined;
    drain.replay({ type: "begin", rows: 4, cols: 20 });
    drain.replay({ type: "data", data: new TextEncoder().encode("fresh-prompt") });
    const done = (async () => {
      result = (await drain.replay({ type: "end" })) ?? undefined;
    })();
    await drain.flush();
    expect(result).toBeUndefined();
    expect(painted).toEqual([]);
    frameRecorder.frames.shift()?.();
    await done;
    expect(result).toBe("committed");
    expect(painted).toEqual(["fresh-prompt"]);
  } finally {
    drain.dispose();
    terminal.dispose();
  }
});

test.each(["begin", "clear", "dispose"] as const)(
  "resolves a pending replay commit as discarded when superseded by %s",
  async (action) => {
    const frameRecorder = createFrameRecorder();
    const terminal = createNativeHeadlessTerminal({ rows: 4, cols: 20, scrollbackLines: 100 });
    const drain = createNativeTerminalOutputDrain({
      write: (chunk) => terminal.write(chunk),
      reset: () => terminal.reset(),
      restoreSize: () => {},
      getViewportState: () => terminal.getViewportState(),
      onPaint: () => {},
      scheduleFrame: frameRecorder.scheduleFrame,
      cancelFrame: frameRecorder.cancelFrame,
    });
    try {
      drain.replay({ type: "begin", rows: 4, cols: 20 });
      drain.replay({ type: "data", data: new TextEncoder().encode("old-prompt") });
      const pending = drain.replay({ type: "end" });
      if (action === "begin") drain.replay({ type: "begin", rows: 4, cols: 20 });
      else if (action === "clear") drain.clear();
      else drain.dispose();
      await expect(pending).resolves.toBe("discarded");
    } finally {
      drain.dispose();
      terminal.dispose();
    }
  },
);
describe("chunked write queue and head-cursor drain semantics", () => {
  function createBaselineDrain(options: {
    write: (chunk: string) => Promise<void>;
    restoreSize: () => void;
    reset: (size?: { rows: number; cols: number }) => void;
    onParse?: (sample: { parsedChars: number; queuedChars: number }) => void;
    chunkChars: number;
    chunksPerTurn: number;
  }) {
    const idleWaiters: Array<() => void> = [];
    type Op =
      | { type: "write"; text: string }
      | { type: "reset"; size?: { rows: number; cols: number } }
      | { type: "restore-size" };
    let operations: Op[] = [];
    let queuedChars = 0;
    let drainScheduled = false;
    let draining = false;
    let disposed = false;
    let replaying = false;
    let generation = 0;
    const replayDecoder = new TextDecoder();

    function resolveIdleIfReady(): void {
      if (drainScheduled || draining || operations.length > 0) return;
      while (idleWaiters.length > 0) idleWaiters.shift()?.();
    }

    function scheduleDrain(): void {
      if (disposed || drainScheduled || draining) return;
      drainScheduled = true;
      queueMicrotask(() => {
        void drainPending();
      });
    }

    async function drainPending(): Promise<void> {
      if (disposed || draining) return;
      drainScheduled = false;
      draining = true;
      const activeGeneration = generation;
      let parsedChunks = 0;
      try {
        while (operations.length > 0 && parsedChunks < options.chunksPerTurn) {
          if (disposed || activeGeneration !== generation) return;
          const operation = operations[0]!;
          if (operation.type !== "write") {
            operations.shift();
            if (operation.type === "reset") options.reset(operation.size);
            else {
              options.restoreSize();
              replaying = false;
            }
            continue;
          }
          const chunk = operation.text.slice(0, options.chunkChars);
          operation.text = operation.text.slice(chunk.length);
          queuedChars -= chunk.length;
          if (!operation.text) operations.shift();
          await options.write(chunk);
          if (disposed || activeGeneration !== generation) return;
          options.onParse?.({ parsedChars: chunk.length, queuedChars });
          parsedChunks += 1;
        }
      } finally {
        draining = false;
        if (!disposed && operations.length > 0) scheduleDrain();
        resolveIdleIfReady();
      }
    }

    return {
      replay(event: import("@getpaseo/client").TerminalReplayEvent): void {
        if (disposed) return;
        if (event.type === "begin") {
          replaying = true;
          generation++;
          replayDecoder.decode();
          operations = [
            {
              type: "reset",
              size: event.rows && event.cols ? { rows: event.rows, cols: event.cols } : undefined,
            },
          ];
          queuedChars = 0;
        } else if (event.type === "data") {
          this.enqueueText(replayDecoder.decode(event.data, { stream: true }));
        } else {
          this.enqueueText(replayDecoder.decode());
          operations.push({ type: "restore-size" });
        }
        scheduleDrain();
      },
      enqueueText(text: string): void {
        if (disposed || !text) return;
        const last = operations.at(-1);
        if (last?.type === "write") last.text += text;
        else operations.push({ type: "write", text });
        queuedChars += text.length;
        scheduleDrain();
      },
      resize(): void {
        if (disposed || replaying) return;
        operations.push({ type: "restore-size" });
        scheduleDrain();
      },
      clear(): void {
        if (disposed) return;
        generation += 1;
        operations = [{ type: "restore-size" }, { type: "reset" }];
        queuedChars = 0;
        replayDecoder.decode();
        scheduleDrain();
        resolveIdleIfReady();
      },
      flush(): Promise<void> {
        if (!drainScheduled && !draining && operations.length === 0) return Promise.resolve();
        scheduleDrain();
        return new Promise((resolve) => {
          idleWaiters.push(resolve);
        });
      },
      dispose(): void {
        disposed = true;
        generation += 1;
        operations = [];
        queuedChars = 0;
        while (idleWaiters.length > 0) idleWaiters.shift()?.();
      },
    };
  }

  test("drains multi-MB replays across single and fragmented chunks with exact telemetry", async () => {
    const chunkChars = 64 * 1024;
    const totalBytes = 4 * 1024 * 1024 + 12345;
    const line = "0123456789abcdef".repeat(4);
    const fullText = line.repeat(Math.ceil(totalBytes / line.length)).slice(0, totalBytes);
    const encoded = new TextEncoder().encode(fullText);

    const writes: string[] = [];
    const samples: Array<{ parsedChars: number; queuedChars: number }> = [];
    let resets = 0;
    let restores = 0;
    const drain = createNativeTerminalOutputDrain({
      write: async (chunk) => {
        writes.push(chunk);
      },
      reset: () => {
        resets += 1;
      },
      restoreSize: () => {
        restores += 1;
      },
      getViewportState: () => null,
      onPaint: () => {},
      onParse: ({ parsedChars, queuedChars }) => samples.push({ parsedChars, queuedChars }),
      chunkChars,
    });

    drain.replay({ type: "begin", rows: 24, cols: 80 });
    // Mix a large 2MB chunk with many small 4KB chunks
    const splitAt = 2 * 1024 * 1024;
    drain.replay({ type: "data", data: encoded.subarray(0, splitAt) });
    for (let offset = splitAt; offset < encoded.length; offset += 4096) {
      drain.replay({ type: "data", data: encoded.subarray(offset, offset + 4096) });
    }
    drain.replay({ type: "end" });
    await drain.flush();

    expect(resets).toBe(1);
    expect(restores).toBe(1);
    expect(drain.getQueuedChars()).toBe(0);
    expect(writes.join("")).toBe(fullText);

    const expectedChunkCount = Math.ceil(fullText.length / chunkChars);
    expect(writes).toHaveLength(expectedChunkCount);
    expect(samples).toHaveLength(expectedChunkCount);
    let remaining = fullText.length;
    for (let i = 0; i < expectedChunkCount; i++) {
      const expectedLen = Math.min(chunkChars, remaining);
      remaining -= expectedLen;
      expect(writes[i]!.length).toBe(expectedLen);
      expect(samples[i]).toEqual({ parsedChars: expectedLen, queuedChars: remaining });
    }
  });

  test("handles interleaved enqueueText, resize, and concurrent flush waiters beyond compaction threshold", async () => {
    const events: string[] = [];
    const drain = createNativeTerminalOutputDrain({
      write: async (chunk) => {
        events.push(`w:${chunk}`);
      },
      reset: () => {
        events.push("reset");
      },
      restoreSize: () => {
        events.push("resize");
      },
      getViewportState: () => null,
      onPaint: () => {},
      chunkChars: 8,
      chunksPerTurn: 16,
    });

    const flushes: Promise<void>[] = [];
    // Push > 1024 interleaved operations to exercise head-cursor compaction
    for (let i = 0; i < 1200; i++) {
      drain.enqueueText(`a${i}`);
      drain.resize();
      if (i % 10 === 0) {
        flushes.push(drain.flush());
      }
    }

    await Promise.all(flushes);
    expect(drain.getQueuedChars()).toBe(0);
    expect(events).toHaveLength(2400);
    expect(events[0]).toBe("w:a0");
    expect(events[1]).toBe("resize");
    expect(events[2398]).toBe("w:a1199");
    expect(events[2399]).toBe("resize");
  });

  test("matches baseline chunk sequence, telemetry, and operation ordering exactly", async () => {
    const chunkChars = 11;
    const chunksPerTurn = 5;

    async function runScenario(
      factory: (opts: {
        write: (chunk: string) => Promise<void>;
        restoreSize: () => void;
        reset: (size?: { rows: number; cols: number }) => void;
        onParse: (sample: { parsedChars: number; queuedChars: number }) => void;
      }) => Pick<
        ReturnType<typeof createNativeTerminalOutputDrain>,
        "replay" | "enqueueText" | "resize" | "clear" | "flush" | "dispose"
      >,
    ) {
      const log: string[] = [];
      const samples: Array<{ parsedChars: number; queuedChars: number }> = [];
      let midFlightEnqueued = false;

      const drain = factory({
        write: async (chunk) => {
          log.push(`write:${JSON.stringify(chunk)}`);
          await Promise.resolve();
          if (!midFlightEnqueued && chunk.includes("MID")) {
            midFlightEnqueued = true;
            drain.enqueueText("-INFLIGHT-1");
            drain.enqueueText("-INFLIGHT-2");
          }
        },
        restoreSize: () => {
          log.push("restore-size");
        },
        reset: (size) => {
          log.push(`reset:${size ? `${size.rows}x${size.cols}` : "default"}`);
        },
        onParse: ({ parsedChars, queuedChars }) => {
          samples.push({ parsedChars, queuedChars });
        },
      });

      // Fragmented + exact-boundary + oversized + surrogate-pair chunks
      drain.enqueueText("ab");
      drain.enqueueText("cd");
      drain.enqueueText("efghijk"); // exact chunkChars = 11 when coalesced
      drain.enqueueText("0123456789😀XYZ0123456789"); // spans multiple chunks + surrogate pair
      drain.enqueueText(""); // empty ignored
      drain.resize();
      drain.enqueueText("MID-payload-tail-extra");
      drain.enqueueText("12345");
      drain.resize();
      await drain.flush();

      // Replay with mixed fragments + trailing live text
      drain.replay({ type: "begin", rows: 10, cols: 50 });
      const replayBytes = new TextEncoder().encode("replay-line-1\r\n🙂界-replay-line-2\r\n");
      drain.replay({ type: "data", data: replayBytes.subarray(0, 7) });
      drain.replay({ type: "data", data: replayBytes.subarray(7, 20) });
      drain.replay({ type: "data", data: replayBytes.subarray(20) });
      drain.replay({ type: "end" });
      drain.enqueueText("after-replay");
      await drain.flush();

      drain.clear();
      await drain.flush();
      drain.dispose();

      return { log, samples };
    }

    const baseline = await runScenario((opts) =>
      createBaselineDrain({ ...opts, chunkChars, chunksPerTurn }),
    );
    const optimized = await runScenario((opts) =>
      createNativeTerminalOutputDrain({
        ...opts,
        getViewportState: () => null,
        onPaint: () => {},
        chunkChars,
        chunksPerTurn,
      }),
    );

    expect(optimized).toEqual(baseline);
  });
});
