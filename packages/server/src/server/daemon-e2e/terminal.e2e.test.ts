import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  WSOutboundMessageSchema,
  type TerminalState,
  type WSOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  decodeTerminalStreamFrame,
  encodeTerminalStreamFrame,
  TerminalStreamOpcode,
  type TerminalStreamFrame,
} from "@getpaseo/protocol/terminal-stream-protocol";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

type RawSessionEnvelope = Extract<WSOutboundMessage, { type: "session" }>;

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "daemon-terminal-e2e-"));
}

interface CreateTerminalInWorkspaceInput {
  cwd: string;
  name?: string;
  options?: { command?: string; args?: string[] };
}

async function createTerminalInWorkspace(
  client: DaemonClient,
  input: CreateTerminalInWorkspaceInput,
) {
  const opened = await client.openProject(input.cwd);
  if (!opened.workspace) {
    throw new Error(opened.error ?? `Failed to open workspace for ${input.cwd}`);
  }
  return client.createTerminal(input.cwd, input.name, undefined, {
    ...input.options,
    workspaceId: opened.workspace.id,
  });
}

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

function extractStateText(state: Pick<TerminalState, "grid" | "scrollback">): string {
  return [...state.scrollback, ...state.grid]
    .map((row) =>
      row
        .map((cell) => cell.char)
        .join("")
        .trimEnd(),
    )
    .filter((line) => line.length > 0)
    .join("\n");
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 25,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function readHeadlessState(terminal: HeadlessTerminal): TerminalState {
  const buffer = terminal.buffer.active;
  const lines: TerminalState["grid"] = [];
  for (let row = 0; row < buffer.length; row++) {
    const cells: TerminalState["grid"][number] = [];
    for (let col = 0; col < terminal.cols; col++)
      cells.push({ char: buffer.getLine(row)?.getCell(col)?.getChars() ?? "" });
    lines.push(cells);
  }
  return {
    rows: terminal.rows,
    cols: terminal.cols,
    grid: lines.slice(buffer.baseY),
    scrollback: lines.slice(0, buffer.baseY),
    cursor: { row: buffer.cursorY, col: buffer.cursorX },
  };
}

async function waitForTerminalSnapshot(
  client: DaemonClient,
  terminalId: string,
  predicate: (state: TerminalState) => boolean,
  timeout = 10000,
): Promise<TerminalState> {
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timeout waiting for terminal snapshot (${timeout}ms)`));
    }, timeout);

    let terminal: HeadlessTerminal | null = null;
    let writes = Promise.resolve();
    const unsubscribe = client.onTerminalStreamEvent((event) => {
      if (event.terminalId !== terminalId || event.type !== "replay") return;
      const replay = event.replay;
      if (replay.type === "begin") {
        terminal?.dispose();
        terminal = new HeadlessTerminal({
          rows: replay.rows ?? 24,
          cols: replay.cols ?? 80,
          scrollback: 1000,
          allowProposedApi: true,
        });
      } else if (replay.type === "data") {
        const active = terminal!;
        writes = writes.then(() => new Promise<void>((done) => active.write(replay.data, done)));
      } else {
        void writes.then(() => {
          const active = terminal!;
          const state = readHeadlessState(active);
          if (!predicate(state)) return null;
          clearTimeout(timeoutHandle);
          unsubscribe();
          active.dispose();
          resolve(state);
          return null;
        });
      }
    });
  });
}

async function waitForTerminalOutput(
  client: DaemonClient,
  terminalId: string,
  predicate: (text: string) => boolean,
  timeout = 10000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timeout waiting for terminal output (${timeout}ms)`));
    }, timeout);

    const unsubscribe = client.onTerminalStreamEvent((event) => {
      if (event.terminalId !== terminalId || event.type !== "output") {
        return;
      }
      const text = new TextDecoder().decode(event.data);
      if (!predicate(text)) {
        return;
      }
      clearTimeout(timeoutHandle);
      unsubscribe();
      resolve(text);
    });
  });
}

async function connectClient(port: number, clientId: string): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId,
    logger: createLogger(),
    reconnect: { enabled: false },
  });
  await client.connect();
  return client;
}

function toWsBuffer(raw: WebSocket.RawData): Buffer | null {
  if (Buffer.isBuffer(raw)) {
    return raw;
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((part) => (Buffer.isBuffer(part) ? part : Buffer.from(part))));
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

async function connectRawWebSocket(port: number, chunkedReplay = false): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const helloReady = waitForRawSessionMessage(
    ws,
    (message) =>
      message.message.type === "status" && message.message.payload.status === "server_info",
    10000,
  );

  ws.send(
    JSON.stringify({
      type: "hello",
      clientId: `terminal-raw-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      clientType: "cli",
      protocolVersion: 1,
      capabilities: { terminal_chunked_replay: chunkedReplay },
    }),
  );

  await helloReady;
  return ws;
}

async function closeWebSocket(ws: WebSocket, timeout = 5000): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return;
  }
  await new Promise<void>((resolve) => {
    let pendingResolve: (() => void) | null = resolve;
    const timeoutHandle = setTimeout(() => {
      ws.terminate();
    }, timeout);
    const cleanup = () => {
      if (!pendingResolve) return;
      const fn = pendingResolve;
      pendingResolve = null;
      clearTimeout(timeoutHandle);
      ws.off("close", onClose);
      fn();
    };
    const onClose = () => {
      cleanup();
    };
    ws.on("close", onClose);
    ws.close();
  });
}

async function waitForRawSessionMessage(
  ws: WebSocket,
  predicate: (message: RawSessionEnvelope) => boolean,
  timeout = 10000,
): Promise<RawSessionEnvelope> {
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout waiting for raw websocket message (${timeout}ms)`));
    }, timeout);

    const onMessage = (raw: WebSocket.RawData) => {
      const buffer = toWsBuffer(raw);
      const text = typeof raw === "string" ? raw : buffer?.toString("utf8");
      if (!text) {
        return;
      }
      try {
        const parsedResult = WSOutboundMessageSchema.safeParse(JSON.parse(text));
        if (!parsedResult.success || parsedResult.data.type !== "session") {
          return;
        }
        const parsed = parsedResult.data;
        if (!predicate(parsed)) {
          return;
        }
        cleanup();
        resolve(parsed);
      } catch {
        // ignore binary terminal frames
      }
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };

    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}

async function waitForRawBinaryFrame(
  ws: WebSocket,
  predicate: (frame: TerminalStreamFrame) => boolean,
  timeout = 10000,
): Promise<TerminalStreamFrame> {
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      cleanup();
      reject(new Error(`Timeout waiting for terminal frame (${timeout}ms)`));
    }, timeout);

    const onMessage = (raw: WebSocket.RawData) => {
      const buffer = toWsBuffer(raw);
      if (!buffer) {
        return;
      }
      const frame = decodeTerminalStreamFrame(new Uint8Array(buffer));
      if (!frame || !predicate(frame)) {
        return;
      }
      cleanup();
      resolve(frame);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };

    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}

async function waitForNoRawBinaryFrame(ws: WebSocket, timeout = 500): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeoutHandle = setTimeout(() => {
      cleanup();
      resolve();
    }, timeout);

    const onMessage = (raw: WebSocket.RawData) => {
      const buffer = toWsBuffer(raw);
      if (!buffer) {
        return;
      }
      const frame = decodeTerminalStreamFrame(new Uint8Array(buffer));
      if (!frame) {
        cleanup();
        reject(new Error("Received malformed terminal frame"));
        return;
      }
      cleanup();
      reject(new Error(`Unexpected terminal frame with opcode ${frame.opcode}`));
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };

    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}

async function collectRawBinaryFrames(
  ws: WebSocket,
  predicate: (frames: TerminalStreamFrame[]) => boolean,
  timeout = 10000,
): Promise<TerminalStreamFrame[]> {
  return new Promise((resolve, reject) => {
    const frames: TerminalStreamFrame[] = [];
    const timeoutHandle = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out collecting terminal frames (${timeout}ms)`));
    }, timeout);

    const onMessage = (raw: WebSocket.RawData) => {
      const buffer = toWsBuffer(raw);
      if (!buffer) {
        return;
      }
      const frame = decodeTerminalStreamFrame(new Uint8Array(buffer));
      if (!frame) {
        cleanup();
        reject(new Error("Received malformed terminal frame"));
        return;
      }
      frames.push(frame);
      if (!predicate(frames)) {
        return;
      }
      cleanup();
      resolve(frames);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };

    ws.on("message", onMessage);
    ws.on("error", onError);
  });
}

async function decodeRestoreState(
  frame: TerminalStreamFrame,
  terminalId: string,
): Promise<TerminalState> {
  const size = ctx.daemon.daemon.terminalManager!.getTerminal(terminalId)!.getSize();
  const terminal = new HeadlessTerminal({ ...size, scrollback: 1000, allowProposedApi: true });
  try {
    await new Promise<void>((resolve) => terminal.write(frame.payload, resolve));
    return readHeadlessState(terminal);
  } finally {
    terminal.dispose();
  }
}

function getFrameText(frame: TerminalStreamFrame): string {
  if (frame.opcode === TerminalStreamOpcode.Output) {
    return new TextDecoder().decode(frame.payload);
  }
  if (frame.opcode === TerminalStreamOpcode.Restore) {
    return new TextDecoder().decode(frame.payload);
  }
  return "";
}

interface TimedTerminalOutputFrame {
  receivedAtMs: number;
  payloadBytes: number;
  text: string;
}

interface TerminalOutputCapture {
  frames: TimedTerminalOutputFrame[];
  snapshotCount: number;
  stop: () => void;
}

interface TerminalOutputCadenceSummary {
  frameCount: number;
  maxGapMs: number;
  p95GapMs: number;
  lastOutputAfterStopMs: number;
  payloadBytes: number[];
}

interface TerminalRepeatCadenceMeasurement {
  enterSummary: TerminalOutputCadenceSummary;
  keySummary: TerminalOutputCadenceSummary;
  snapshotCount: number;
}

function startTerminalOutputCapture(ws: WebSocket, slot: number): TerminalOutputCapture {
  const decoder = new TextDecoder();
  const frames: TimedTerminalOutputFrame[] = [];
  let snapshotCount = 0;

  const onMessage = (raw: WebSocket.RawData, isBinary: boolean) => {
    if (!isBinary) {
      return;
    }
    const buffer = toWsBuffer(raw);
    if (!buffer) {
      return;
    }
    const frame = decodeTerminalStreamFrame(new Uint8Array(buffer));
    if (!frame || frame.slot !== slot) {
      return;
    }
    if (
      frame.opcode === TerminalStreamOpcode.Restore ||
      frame.opcode === TerminalStreamOpcode.ReplayEnd
    ) {
      snapshotCount += 1;
      return;
    }
    if (frame.opcode !== TerminalStreamOpcode.Output || frame.payload.byteLength === 0) return;
    frames.push({
      receivedAtMs: performance.now(),
      payloadBytes: frame.payload.byteLength,
      text: decoder.decode(frame.payload),
    });
  };

  ws.on("message", onMessage);
  return {
    frames,
    get snapshotCount() {
      return snapshotCount;
    },
    stop: () => {
      ws.off("message", onMessage);
    },
  };
}

function sendRawTerminalInput(ws: WebSocket, slot: number, data: string): void {
  ws.send(
    encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Input,
      slot,
      payload: data,
    }),
  );
}

function createInputModeProbeOptions(): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [
      "-e",
      `
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  if (text.includes("e")) {
    process.stdout.write("\\x1b[>7uKITTY\\n");
  }
  if (text.includes("w")) {
    process.stdout.write("\\x1b[?9001hWIN32\\n");
  }
});
setInterval(() => {}, 1000);
`,
    ],
  };
}

async function repeatRawTerminalInput(input: {
  ws: WebSocket;
  slot: number;
  data: string;
  count: number;
  intervalMs: number;
}): Promise<{
  stoppedAtMs: number;
}> {
  for (let index = 0; index < input.count; index += 1) {
    sendRawTerminalInput(input.ws, input.slot, input.data);
    await new Promise((resolve) => setTimeout(resolve, input.intervalMs));
  }
  return {
    stoppedAtMs: performance.now(),
  };
}

async function waitForTerminalOutputQuiet(
  capture: TerminalOutputCapture,
  quietMs: number,
  timeoutMs: number,
): Promise<void> {
  let lastCount = capture.frames.length;
  let quietStartedAtMs = performance.now();
  const startedAtMs = quietStartedAtMs;

  while (performance.now() - startedAtMs < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    if (capture.frames.length !== lastCount) {
      lastCount = capture.frames.length;
      quietStartedAtMs = performance.now();
      continue;
    }
    if (performance.now() - quietStartedAtMs >= quietMs) {
      return;
    }
  }
}

function summarizeTerminalOutputCadence(input: {
  frames: TimedTerminalOutputFrame[];
  stoppedAtMs: number;
}): TerminalOutputCadenceSummary {
  const gaps = input.frames
    .slice(1)
    .map((frame, index) => frame.receivedAtMs - input.frames[index].receivedAtMs)
    .sort((a, b) => a - b);
  const p95Index =
    gaps.length === 0 ? -1 : Math.min(gaps.length - 1, Math.ceil(gaps.length * 0.95) - 1);
  const lastFrame = input.frames.at(-1);

  return {
    frameCount: input.frames.length,
    maxGapMs: gaps.at(-1) ?? 0,
    p95GapMs: p95Index === -1 ? 0 : gaps[p95Index],
    lastOutputAfterStopMs: lastFrame ? lastFrame.receivedAtMs - input.stoppedAtMs : 0,
    payloadBytes: input.frames.map((frame) => frame.payloadBytes),
  };
}

function getTerminalOutputCadenceFailures(
  label: string,
  summary: TerminalOutputCadenceSummary,
  limits: {
    minFrames: number;
    maxP95GapMs: number;
    maxLastOutputAfterStopMs: number;
  },
): string[] {
  const failures: string[] = [];
  if (summary.frameCount < limits.minFrames) {
    failures.push(`${label}: frameCount ${summary.frameCount} < ${limits.minFrames}`);
  }
  if (summary.p95GapMs >= limits.maxP95GapMs) {
    failures.push(`${label}: p95GapMs ${summary.p95GapMs.toFixed(1)} >= ${limits.maxP95GapMs}`);
  }
  if (summary.lastOutputAfterStopMs >= limits.maxLastOutputAfterStopMs) {
    failures.push(
      `${label}: lastOutputAfterStopMs ${summary.lastOutputAfterStopMs.toFixed(1)} >= ${limits.maxLastOutputAfterStopMs}`,
    );
  }
  return failures;
}

function expectTerminalOutputCadences(input: {
  enterSummary: TerminalOutputCadenceSummary;
  keySummary: TerminalOutputCadenceSummary;
  snapshotCount: number;
}): void {
  const failures = [
    ...getTerminalOutputCadenceFailures("enter-repeat", input.enterSummary, {
      minFrames: 20,
      maxP95GapMs: 120,
      maxLastOutputAfterStopMs: Number.POSITIVE_INFINITY,
    }),
    ...getTerminalOutputCadenceFailures("key-repeat-after-enter-repeat", input.keySummary, {
      minFrames: 40,
      maxP95GapMs: 60,
      maxLastOutputAfterStopMs: 150,
    }),
  ];
  if (input.snapshotCount > 0) {
    failures.push(`unexpected live snapshot count ${input.snapshotCount} > 0`);
  }
  if (failures.length === 0) {
    return;
  }
  throw new Error(
    `terminal output cadence failed: ${failures.join("; ")}\n${JSON.stringify(input)}`,
  );
}

async function measureRepeatCadenceForTerminal(input: {
  cwd: string;
  name: string;
  options?: { command?: string; args?: string[] };
  setupInput?: string;
}): Promise<TerminalRepeatCadenceMeasurement> {
  const created = await createTerminalInWorkspace(ctx.client, {
    cwd: input.cwd,
    name: input.name,
    options: input.options,
  });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    const slot = await subscribeRawTerminal(ws, terminalId, `sub-repeat-cadence-${input.name}`);
    await waitForRawBinaryFrame(
      ws,
      (frame) => frame.slot === slot && frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (input.setupInput) {
      sendRawTerminalInput(ws, slot, input.setupInput);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const enterCapture = startTerminalOutputCapture(ws, slot);
    const enterRepeat = await repeatRawTerminalInput({
      ws,
      slot,
      data: "\r",
      count: 120,
      intervalMs: 15,
    });
    await waitForTerminalOutputQuiet(enterCapture, 700, 10000);
    enterCapture.stop();
    const enterSummary = summarizeTerminalOutputCadence({
      frames: enterCapture.frames,
      stoppedAtMs: enterRepeat.stoppedAtMs,
    });

    await new Promise((resolve) => setTimeout(resolve, 500));

    const keyCapture = startTerminalOutputCapture(ws, slot);
    const keyRepeat = await repeatRawTerminalInput({
      ws,
      slot,
      data: "k",
      count: 80,
      intervalMs: 15,
    });
    await waitForTerminalOutputQuiet(keyCapture, 250, 3000);
    keyCapture.stop();
    const keySummary = summarizeTerminalOutputCadence({
      frames: keyCapture.frames,
      stoppedAtMs: keyRepeat.stoppedAtMs,
    });

    return {
      enterSummary,
      keySummary,
      snapshotCount: enterCapture.snapshotCount + keyCapture.snapshotCount,
    };
  } finally {
    await closeWebSocket(ws);
  }
}

async function expectRepeatCadenceForTerminal(input: {
  cwd: string;
  name: string;
  options?: { command?: string; args?: string[] };
  setupInput?: string;
}): Promise<void> {
  const measurement = await measureRepeatCadenceForTerminal(input);
  expectTerminalOutputCadences(measurement);
}

async function subscribeRawTerminal(
  ws: WebSocket,
  terminalId: string,
  requestId: string,
  restore?: {
    mode: "live" | "visible-snapshot" | "full-snapshot";
    scrollbackLines?: number;
    size?: { rows: number; cols: number };
  },
): Promise<number> {
  const ready = waitForRawSessionMessage(
    ws,
    (message) =>
      message.message.type === "subscribe_terminal_response" &&
      message.message.payload.requestId === requestId,
    10000,
  );

  ws.send(
    JSON.stringify({
      type: "session",
      message: {
        type: "subscribe_terminal_request",
        terminalId,
        requestId,
        ...(restore ? { restore } : {}),
      },
    }),
  );

  const message = await ready;
  if (message.message.type !== "subscribe_terminal_response") {
    throw new Error("Expected subscribe_terminal_response");
  }
  if (message.message.payload.error !== null) {
    throw new Error(
      `Expected successful subscribe_terminal_response: ${message.message.payload.error}`,
    );
  }
  expect(message.message.payload).not.toHaveProperty("state");
  return message.message.payload.slot;
}

let ctx: DaemonTestContext;
let tempDirs: string[];

beforeEach(async () => {
  ctx = await createDaemonTestContext();
  tempDirs = [];
});

afterEach(async () => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  await ctx.cleanup();
}, 60000);

test("lists terminals for a directory", async () => {
  const cwd = tmpCwd();

  const list = await ctx.client.listTerminals(cwd);

  expect(list.cwd).toBe(cwd);
  expect(list.terminals).toEqual([]);

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("client connects and receives a snapshot of the current terminal state", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;

  ctx.client.sendTerminalInput(terminalId, {
    type: "input",
    data: "printf 'hello\\n'\r",
  });
  await new Promise((resolve) => setTimeout(resolve, 300));

  const snapshotPromise = waitForTerminalSnapshot(ctx.client, terminalId, (state) =>
    extractStateText(state).includes("hello"),
  );
  await ctx.client.subscribeTerminal(terminalId);
  const snapshot = await snapshotPromise;

  expect(extractStateText(snapshot)).toContain("hello");

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("live terminal restore skips the initial snapshot", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "printf 'before-live\\n'\r",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const slot = await subscribeRawTerminal(ws, terminalId, "subscribe-live", { mode: "live" });
    const outputFramesPromise = collectRawBinaryFrames(
      ws,
      (frames) => frames.some((frame) => getFrameText(frame).includes("after-live")),
      10000,
    );
    ws.send(
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        slot,
        payload: "printf 'after-live\\n'\r",
      }),
    );
    const outputFrames = await outputFramesPromise;
    const outputText = outputFrames.map((frame) => getFrameText(frame)).join("");

    expect(outputText).toContain("after-live");
    expect(outputText).not.toContain("before-live");
    expect(outputFrames.some((frame) => frame.opcode === TerminalStreamOpcode.Restore)).toBe(false);
  } finally {
    await closeWebSocket(ws);
  }

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("visible terminal restore sends bounded ANSI history", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, {
    cwd,
    options: {
      command: "/bin/sh",
      args: [
        "-lc",
        "i=1; while [ $i -le 1200 ]; do printf 'restore-line-%04d\\n' $i; i=$((i+1)); done; sleep 30",
      ],
    },
  });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    await waitForCondition(async () => {
      const capture = await ctx.client.captureTerminal(terminalId);
      return capture.lines.join("\n").includes("restore-line-1200");
    }, 10000);

    const restoreFramePromise = waitForRawBinaryFrame(
      ws,
      (frame) => frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );
    await subscribeRawTerminal(ws, terminalId, "subscribe-visible", {
      mode: "visible-snapshot",
      scrollbackLines: 5,
      size: { rows: 10, cols: 80 },
    });
    const restoreFrame = await restoreFramePromise;
    const restoreText = getFrameText(restoreFrame);
    const restoredLines = restoreText.match(/restore-line-\d{4}/g) ?? [];

    expect(restoredLines[0]).toBe("restore-line-1187");
    expect(restoredLines.at(-1)).toBe("restore-line-1200");
    expect(restoreText).not.toContain("restore-line-1186");
    expect(restoreText).not.toContain("restore-line-0001");
    expect(restoredLines.length).toBeLessThanOrEqual(15);
  } finally {
    await closeWebSocket(ws);
  }

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("propagates debounced terminal titles through list responses and snapshots", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, {
    cwd,
    options: {
      command: "/bin/sh",
      args: ["-lc", "printf '\\033]0;Build Output\\007'; sleep 2"],
    },
  });
  const terminalId = created.terminal!.id;

  let listedTitle: string | undefined;
  const start = Date.now();
  while (Date.now() - start < 10000) {
    const list = await ctx.client.listTerminals(cwd);
    listedTitle = list.terminals.find((terminal) => terminal.id === terminalId)?.title;
    if (listedTitle === "Build Output") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(listedTitle).toBe("Build Output");

  const attached = await ctx.client.subscribeTerminal(terminalId);
  expect(attached.error).toBeNull();
  const afterAttach = await ctx.client.listTerminals(cwd);
  expect(afterAttach.terminals.find((terminal) => terminal.id === terminalId)?.title).toBe(
    "Build Output",
  );

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("subscribe response is sent before the initial snapshot frame", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "printf 'hello-ordering\\n'\r",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const observed = await new Promise<Array<"response" | "snapshot">>((resolve, reject) => {
      const events: Array<"response" | "snapshot"> = [];
      const timeoutHandle = setTimeout(() => {
        cleanup();
        reject(new Error("Timed out waiting for subscribe response and snapshot"));
      }, 10000);

      const cleanup = () => {
        clearTimeout(timeoutHandle);
        ws.off("message", onMessage);
        ws.off("error", onError);
      };

      const maybeResolve = () => {
        if (!events.includes("response") || !events.includes("snapshot")) {
          return;
        }
        cleanup();
        resolve(events);
      };

      const onMessage = (raw: WebSocket.RawData) => {
        const buffer = toWsBuffer(raw);
        const text = typeof raw === "string" ? raw : buffer?.toString("utf8");
        if (text) {
          try {
            const parsedResult = WSOutboundMessageSchema.safeParse(JSON.parse(text));
            if (
              parsedResult.success &&
              parsedResult.data.type === "session" &&
              parsedResult.data.message.type === "subscribe_terminal_response" &&
              parsedResult.data.message.payload.requestId === "sub-ordering"
            ) {
              events.push("response");
              maybeResolve();
              return;
            }
          } catch {
            // ignore non-session text frames
          }
        }

        if (!buffer) {
          return;
        }
        const frame = decodeTerminalStreamFrame(new Uint8Array(buffer));
        if (frame?.opcode !== TerminalStreamOpcode.Restore) {
          return;
        }
        if (!getFrameText(frame).includes("hello-ordering")) return;
        events.push("snapshot");
        maybeResolve();
      };

      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      ws.on("message", onMessage);
      ws.on("error", onError);
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "subscribe_terminal_request",
            terminalId,
            requestId: "sub-ordering",
          },
        }),
      );
    });

    expect(observed).toEqual(["response", "snapshot"]);
  } finally {
    await closeWebSocket(ws);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("client sends input and receives output as raw bytes", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;

  const outputPromise = waitForTerminalOutput(ctx.client, terminalId, (text) =>
    text.includes("binary-stream"),
  );
  await ctx.client.subscribeTerminal(terminalId);
  ctx.client.sendTerminalInput(terminalId, {
    type: "input",
    data: "echo binary-stream\r",
  });

  expect(await outputPromise).toContain("binary-stream");

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("default zsh terminal does not eagerly flush full state during repeat bursts", async () => {
  await expectRepeatCadenceForTerminal({
    cwd: process.cwd(),
    name: "default-zsh-repeat-cadence",
  });
}, 30000);

test("one client can stream two terminals concurrently", async () => {
  const cwd = tmpCwd();
  const firstCreated = await createTerminalInWorkspace(ctx.client, { cwd, name: "first" });
  const secondCreated = await createTerminalInWorkspace(ctx.client, { cwd, name: "second" });
  const firstTerminalId = firstCreated.terminal!.id;
  const secondTerminalId = secondCreated.terminal!.id;

  const firstSubscribe = await ctx.client.subscribeTerminal(firstTerminalId);
  const secondSubscribe = await ctx.client.subscribeTerminal(secondTerminalId);

  expect(firstSubscribe.error).toBeNull();
  expect(secondSubscribe.error).toBeNull();
  if (firstSubscribe.error !== null || secondSubscribe.error !== null) {
    throw new Error("Expected both terminal subscriptions to succeed");
  }
  expect(firstSubscribe.slot).not.toBe(secondSubscribe.slot);

  const firstOutput = waitForTerminalOutput(ctx.client, firstTerminalId, (text) =>
    text.includes("from-first"),
  );
  const secondOutput = waitForTerminalOutput(ctx.client, secondTerminalId, (text) =>
    text.includes("from-second"),
  );

  ctx.client.sendTerminalInput(firstTerminalId, {
    type: "input",
    data: "echo from-first\r",
  });
  ctx.client.sendTerminalInput(secondTerminalId, {
    type: "input",
    data: "echo from-second\r",
  });

  expect(await firstOutput).toContain("from-first");
  expect(await secondOutput).toContain("from-second");

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("disconnect and reconnect both receive the current snapshot", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;

  const observation = await ctx.client.subscribeTerminal(terminalId);
  await observation.subscription.release();

  ctx.client.sendTerminalInput(terminalId, {
    type: "input",
    data: "echo while-detached\r",
  });
  await new Promise((resolve) => setTimeout(resolve, 300));

  const snapshotPromise = waitForTerminalSnapshot(ctx.client, terminalId, (state) =>
    extractStateText(state).includes("while-detached"),
  );
  await ctx.client.subscribeTerminal(terminalId);

  expect(extractStateText(await snapshotPromise)).toContain("while-detached");

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("reconnected terminal streams replay active input modes after the snapshot", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, {
    cwd,
    name: "input-mode-probe",
    options: createInputModeProbeOptions(),
  });
  const terminalId = created.terminal!.id;
  const firstWs = await connectRawWebSocket(ctx.daemon.port);

  try {
    const firstSlot = await subscribeRawTerminal(firstWs, terminalId, "sub-input-mode-first");
    await waitForRawBinaryFrame(
      firstWs,
      (frame) => frame.slot === firstSlot && frame.opcode === TerminalStreamOpcode.Restore,
    );
    sendRawTerminalInput(firstWs, firstSlot, "e");
    await waitForRawBinaryFrame(
      firstWs,
      (frame) =>
        frame.slot === firstSlot &&
        frame.opcode === TerminalStreamOpcode.Output &&
        getFrameText(frame).includes("KITTY"),
    );
    sendRawTerminalInput(firstWs, firstSlot, "w");
    await waitForRawBinaryFrame(
      firstWs,
      (frame) =>
        frame.slot === firstSlot &&
        frame.opcode === TerminalStreamOpcode.Output &&
        getFrameText(frame).includes("WIN32"),
    );
  } finally {
    await closeWebSocket(firstWs);
  }

  const secondWs = await connectRawWebSocket(ctx.daemon.port);
  try {
    const secondSlot = await subscribeRawTerminal(secondWs, terminalId, "sub-input-mode-second");
    await waitForRawBinaryFrame(
      secondWs,
      (frame) => frame.slot === secondSlot && frame.opcode === TerminalStreamOpcode.Restore,
    );
    const replay = await waitForRawBinaryFrame(
      secondWs,
      (frame) =>
        frame.slot === secondSlot &&
        frame.opcode === TerminalStreamOpcode.Output &&
        getFrameText(frame).includes("\x1b[=7;1u"),
    );

    expect(getFrameText(replay)).toContain("\x1b[=7;1u");
    expect(getFrameText(replay)).toContain("\x1b[?9001h");
  } finally {
    await closeWebSocket(secondWs);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("reconnected terminal streams do not replay input modes before they are enabled", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, {
    cwd,
    name: "input-mode-inactive-probe",
    options: createInputModeProbeOptions(),
  });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    const slot = await subscribeRawTerminal(ws, terminalId, "sub-input-mode-inactive");
    await waitForRawBinaryFrame(
      ws,
      (frame) => frame.slot === slot && frame.opcode === TerminalStreamOpcode.Restore,
    );
    await waitForNoRawBinaryFrame(ws, 300);
  } finally {
    await closeWebSocket(ws);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("fast output to a slow websocket client falls back to a snapshot", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  await subscribeRawTerminal(ws, terminalId, "sub-raw");
  await waitForRawBinaryFrame(ws, (frame) => frame.opcode === TerminalStreamOpcode.Restore, 10000);

  const rawSocket = (ws as WebSocket & { _socket?: { pause: () => void; resume: () => void } })
    ._socket;
  expect(rawSocket).toBeDefined();

  rawSocket!.pause();
  ctx.client.sendTerminalInput(terminalId, {
    type: "input",
    data: `node -e 'process.stdout.write("A".repeat(${8 * 1024 * 1024}))'\r`,
  });

  await new Promise((resolve) => setTimeout(resolve, 750));
  const catchUpFramePromise = waitForRawBinaryFrame(
    ws,
    (frame) => frame.opcode === TerminalStreamOpcode.Restore,
    15000,
  );
  rawSocket!.resume();
  const catchUpFrame = await catchUpFramePromise;
  expect(catchUpFrame.opcode).toBe(TerminalStreamOpcode.Restore);

  await closeWebSocket(ws);
  rmSync(cwd, { recursive: true, force: true });
}, 40000);

test("multiple clients on the same terminal each receive output independently", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const secondClient = await connectClient(
    ctx.daemon.port,
    `terminal-secondary-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  try {
    const firstOutput = waitForTerminalOutput(ctx.client, terminalId, (text) =>
      text.includes("fanout"),
    );
    const secondOutput = waitForTerminalOutput(secondClient, terminalId, (text) =>
      text.includes("fanout"),
    );

    await ctx.client.subscribeTerminal(terminalId);
    await secondClient.subscribeTerminal(terminalId);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo fanout\r",
    });

    expect(await firstOutput).toContain("fanout");
    expect(await secondOutput).toContain("fanout");
  } finally {
    await secondClient.close();
  }

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("resize updates server dimensions without sending a live snapshot", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  await ctx.client.subscribeTerminal(terminalId);
  ctx.client.sendTerminalInput(terminalId, {
    type: "resize",
    rows: 10,
    cols: 40,
  });

  await new Promise((resolve) => setTimeout(resolve, 300));

  const state = ctx.daemon.daemon.terminalManager?.getTerminal(terminalId)?.getSize();
  expect(state?.rows).toBe(10);
  expect(state?.cols).toBe(40);

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("the latest resize from any attached client owns the PTY size", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const mobileClient = await connectClient(
    ctx.daemon.port,
    `terminal-mobile-resize-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  const readSize = () => {
    const state = ctx.daemon.daemon.terminalManager?.getTerminal(terminalId)?.getSize();
    return state ? { rows: state.rows, cols: state.cols } : null;
  };
  const expectSize = async (size: { rows: number; cols: number }) => {
    await expect.poll(readSize, { timeout: 5_000 }).toEqual(size);
  };

  try {
    await ctx.client.subscribeTerminal(terminalId);
    await mobileClient.subscribeTerminal(terminalId);

    ctx.client.sendTerminalInput(terminalId, {
      type: "resize",
      rows: 56,
      cols: 200,
    });
    await expectSize({ rows: 56, cols: 200 });

    mobileClient.sendTerminalInput(terminalId, {
      type: "resize",
      rows: 42,
      cols: 54,
    });
    await expectSize({ rows: 42, cols: 54 });

    // Staying attached and receiving output cannot implicitly take ownership back.
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "printf 'passive-client-output\\n'\r",
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readSize()).toEqual({ rows: 42, cols: 54 });

    ctx.client.sendTerminalInput(terminalId, {
      type: "resize",
      rows: 38,
      cols: 81,
    });
    await expectSize({ rows: 38, cols: 81 });

    mobileClient.sendTerminalInput(terminalId, {
      type: "resize",
      rows: 42,
      cols: 54,
    });
    await expectSize({ rows: 42, cols: 54 });
  } finally {
    await mobileClient.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("resize does not stall streamed output for an attached client", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const secondClient = await connectClient(
    ctx.daemon.port,
    `terminal-resize-stream-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  try {
    await ctx.client.subscribeTerminal(terminalId);
    await secondClient.subscribeTerminal(terminalId);

    secondClient.sendTerminalInput(terminalId, {
      type: "resize",
      rows: 12,
      cols: 40,
    });

    const firstOutput = waitForTerminalOutput(ctx.client, terminalId, (text) =>
      text.includes("after-resize-stream"),
    );
    const secondOutput = waitForTerminalOutput(secondClient, terminalId, (text) =>
      text.includes("after-resize-stream"),
    );

    secondClient.sendTerminalInput(terminalId, {
      type: "input",
      data: "printf 'after-resize-stream\\n'\r",
    });

    expect(await firstOutput).toContain("after-resize-stream");
    expect(await secondOutput).toContain("after-resize-stream");
  } finally {
    await secondClient.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("terminal exits notify the client", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;

  let sawExit = false;
  const unsubscribe = ctx.client.on("terminal_stream_exit", (message) => {
    if (message.type !== "terminal_stream_exit") {
      return;
    }
    if (message.payload.terminalId === terminalId) {
      sawExit = true;
    }
  });

  await ctx.client.subscribeTerminal(terminalId);
  const kill = await ctx.client.killTerminal(terminalId);
  expect(kill.success).toBe(true);

  await waitForCondition(() => sawExit, 10000);
  unsubscribe();

  rmSync(cwd, { recursive: true, force: true });
}, 30000);

test("websocket terminate then new connection gets snapshot with all prior output", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const firstSocket = await connectRawWebSocket(ctx.daemon.port);

  try {
    await subscribeRawTerminal(firstSocket, terminalId, "sub-drop-a");
    const initialSnapshot = await waitForRawBinaryFrame(
      firstSocket,
      (frame) => frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );
    expect(initialSnapshot.opcode).toBe(TerminalStreamOpcode.Restore);

    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "printf 'before-drop\\n'\r",
    });
    const beforeDropFrame = await waitForRawBinaryFrame(
      firstSocket,
      (frame) => getFrameText(frame).includes("before-drop"),
      10000,
    );
    expect(getFrameText(beforeDropFrame)).toContain("before-drop");

    await new Promise<void>((resolve) => {
      firstSocket.once("close", () => resolve());
      firstSocket.terminate();
    });

    const secondClient = await connectClient(
      ctx.daemon.port,
      `terminal-drop-input-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    try {
      secondClient.sendTerminalInput(terminalId, {
        type: "input",
        data: "printf 'while-dead\\n'\r",
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      await secondClient.close();
    }

    const secondSocket = await connectRawWebSocket(ctx.daemon.port);
    try {
      await subscribeRawTerminal(secondSocket, terminalId, "sub-drop-b");
      const reconnectFrame = await waitForRawBinaryFrame(secondSocket, () => true, 10000);
      expect(reconnectFrame.opcode).toBe(TerminalStreamOpcode.Restore);

      const state = await decodeRestoreState(reconnectFrame, terminalId);
      expect(state).not.toBeNull();
      expect(extractStateText(state!)).toContain("before-drop");
      expect(extractStateText(state!)).toContain("while-dead");
    } finally {
      await closeWebSocket(secondSocket);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("two clients can both send input and each sees its own output", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const secondClient = await connectClient(
    ctx.daemon.port,
    `terminal-input-dual-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  try {
    await ctx.client.subscribeTerminal(terminalId);
    await secondClient.subscribeTerminal(terminalId);

    const firstOwnOutput = waitForTerminalOutput(ctx.client, terminalId, (text) =>
      text.includes("from-a"),
    );
    const secondOwnOutput = waitForTerminalOutput(secondClient, terminalId, (text) =>
      text.includes("from-b"),
    );

    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo from-a\r",
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    secondClient.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo from-b\r",
    });

    expect(await firstOwnOutput).toContain("from-a");
    expect(await secondOwnOutput).toContain("from-b");
  } finally {
    await secondClient.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("snapshot fidelity through websocket decode preserves dimensions and visible text", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, {
    cwd,
    name: "Snapshot Fidelity",
  });
  const terminalId = created.terminal!.id;

  ctx.client.sendTerminalInput(terminalId, {
    type: "input",
    data: "printf 'line1\\nline2\\nline3\\n'\r",
  });
  await new Promise((resolve) => setTimeout(resolve, 300));

  const ws = await connectRawWebSocket(ctx.daemon.port);
  try {
    await subscribeRawTerminal(ws, terminalId, "sub-fidelity");
    const snapshotFrame = await waitForRawBinaryFrame(
      ws,
      (frame) => frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );

    const state = await decodeRestoreState(snapshotFrame, terminalId);
    expect(state).not.toBeNull();
    expect(state).toMatchObject({
      rows: 24,
      cols: 80,
      cursor: expect.any(Object),
      grid: expect.any(Array),
      scrollback: expect.any(Array),
    });
    expect(extractStateText(state!)).toContain("line1");
    expect(extractStateText(state!)).toContain("line2");
    expect(extractStateText(state!)).toContain("line3");
  } finally {
    await closeWebSocket(ws);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("terminal exit prevents resubscribe and sends no frames after exit", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    await subscribeRawTerminal(ws, terminalId, "sub-exit");
    await waitForRawBinaryFrame(
      ws,
      (frame) => frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );

    const exitMessagePromise = waitForRawSessionMessage(
      ws,
      (message) =>
        message.message.type === "terminal_stream_exit" &&
        message.message.payload.terminalId === terminalId,
      10000,
    );
    const kill = await ctx.client.killTerminal(terminalId);
    expect(kill.success).toBe(true);
    const exitMessage = await exitMessagePromise;
    expect(exitMessage.message.type).toBe("terminal_stream_exit");

    await expect(ctx.client.subscribeTerminal(terminalId)).rejects.toThrow("Terminal not found");
    await waitForNoRawBinaryFrame(ws, 750);
  } finally {
    await closeWebSocket(ws);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("empty input frame does not crash the server", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    const slot = await subscribeRawTerminal(ws, terminalId, "sub-empty-input");
    await waitForRawBinaryFrame(
      ws,
      (frame) => frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );

    ws.send(
      encodeTerminalStreamFrame({
        opcode: TerminalStreamOpcode.Input,
        slot,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ws.readyState).toBe(WebSocket.OPEN);

    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo alive\r",
    });
    const aliveFrame = await waitForRawBinaryFrame(
      ws,
      (frame) => getFrameText(frame).includes("alive"),
      10000,
    );
    expect(getFrameText(aliveFrame)).toContain("alive");
  } finally {
    await closeWebSocket(ws);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);

test("1MB output burst keeps frames decodable and terminal usable afterward", async () => {
  const cwd = tmpCwd();
  const created = await createTerminalInWorkspace(ctx.client, { cwd });
  const terminalId = created.terminal!.id;
  const ws = await connectRawWebSocket(ctx.daemon.port);

  try {
    await subscribeRawTerminal(ws, terminalId, "sub-large-output");
    await waitForRawBinaryFrame(
      ws,
      (frame) => frame.opcode === TerminalStreamOpcode.Restore,
      10000,
    );

    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: `node -e "process.stdout.write('X'.repeat(${1024 * 1024}))"\r`,
    });

    const frames = await collectRawBinaryFrames(
      ws,
      (collectedFrames) => {
        const outputBytes = collectedFrames
          .filter((frame) => frame.opcode === TerminalStreamOpcode.Output)
          .reduce((sum, frame) => sum + frame.payload.byteLength, 0);
        return (
          outputBytes >= 1024 * 1024 ||
          collectedFrames.some((frame) => frame.opcode === TerminalStreamOpcode.Restore)
        );
      },
      20000,
    );

    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(
        frame.opcode === TerminalStreamOpcode.Output ||
          frame.opcode === TerminalStreamOpcode.Restore,
      ).toBe(true);
    }

    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo after-burst\r",
    });
    const postBurstFrame = await waitForRawBinaryFrame(
      ws,
      (frame) => getFrameText(frame).includes("after-burst"),
      10000,
    );
    expect(getFrameText(postBurstFrame)).toContain("after-burst");
  } finally {
    await closeWebSocket(ws);
    rmSync(cwd, { recursive: true, force: true });
  }
}, 40000);

describe("capture", () => {
  test("captures visible terminal output as plain text", async () => {
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const created = await createTerminalInWorkspace(ctx.client, { cwd });
    const terminalId = created.terminal!.id;

    await ctx.client.subscribeTerminal(terminalId);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo hello world\r",
    });
    await waitForTerminalOutput(
      ctx.client,
      terminalId,
      (text) => text.includes("hello world"),
      15000,
    );

    const capture = await ctx.client.captureTerminal(terminalId);

    expect(capture.lines.join("\n")).toContain("hello world");
    expect(capture.totalLines).toBeGreaterThan(0);
  }, 15000);

  test("captures with start/end line range", async () => {
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const created = await createTerminalInWorkspace(ctx.client, { cwd });
    const terminalId = created.terminal!.id;

    await ctx.client.subscribeTerminal(terminalId);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo line1\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("line1"), 15000);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo line2\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("line2"), 15000);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo line3\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("line3"), 15000);

    const fullCapture = await ctx.client.captureTerminal(terminalId);
    const rangedCapture = await ctx.client.captureTerminal(terminalId, {
      start: 0,
      end: 2,
    });

    expect(rangedCapture.lines).toHaveLength(3);
    expect(rangedCapture.totalLines).toBe(fullCapture.totalLines);
  }, 15000);

  test("supports negative line indices", async () => {
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const created = await createTerminalInWorkspace(ctx.client, { cwd });
    const terminalId = created.terminal!.id;

    await ctx.client.subscribeTerminal(terminalId);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo alpha\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("alpha"), 15000);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo beta\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("beta"), 15000);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "echo gamma\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("gamma"), 15000);

    const capture = await ctx.client.captureTerminal(terminalId, {
      start: -3,
    });

    expect(capture.lines).toHaveLength(3);
  }, 15000);

  test("strips ANSI by default", async () => {
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const created = await createTerminalInWorkspace(ctx.client, { cwd });
    const terminalId = created.terminal!.id;

    await ctx.client.subscribeTerminal(terminalId);
    ctx.client.sendTerminalInput(terminalId, {
      type: "input",
      data: "printf '\\033[31mred text\\033[0m\\n'\r",
    });
    await waitForTerminalOutput(ctx.client, terminalId, (text) => text.includes("red text"), 15000);

    const capture = await ctx.client.captureTerminal(terminalId);
    const capturedText = capture.lines.join("\n");

    expect(capturedText).toContain("red text");
    expect(capturedText).not.toContain("\u001b[31m");
  }, 15000);

  test("returns empty for non-existent terminal", async () => {
    const capture = await ctx.client.captureTerminal("terminal-does-not-exist");

    expect(capture.lines).toEqual([]);
    expect(capture.totalLines).toBe(0);
  });
});

describe("list terminals across directories", () => {
  test("lists terminals from all directories when cwd is omitted", async () => {
    const cwd1 = tmpCwd();
    const cwd2 = tmpCwd();
    tempDirs.push(cwd1, cwd2);

    const firstCreated = await createTerminalInWorkspace(ctx.client, {
      cwd: cwd1,
      name: "first-terminal",
    });
    const secondCreated = await createTerminalInWorkspace(ctx.client, {
      cwd: cwd2,
      name: "second-terminal",
    });

    const list = await ctx.client.listTerminals();

    expect(list).not.toHaveProperty("cwd");
    expect(list.terminals).toEqual(
      expect.arrayContaining([
        {
          id: firstCreated.terminal!.id,
          name: "first-terminal",
        },
        {
          id: secondCreated.terminal!.id,
          name: "second-terminal",
        },
      ]),
    );
  });

  test("lists terminals for specific directory when cwd is provided", async () => {
    const cwd1 = tmpCwd();
    const cwd2 = tmpCwd();
    tempDirs.push(cwd1, cwd2);

    const firstCreated = await createTerminalInWorkspace(ctx.client, {
      cwd: cwd1,
      name: "cwd-one-terminal",
    });
    await createTerminalInWorkspace(ctx.client, { cwd: cwd2, name: "cwd-two-terminal" });

    const list = await ctx.client.listTerminals(cwd1);

    expect(list.cwd).toBe(cwd1);
    expect(list.terminals).toEqual([
      {
        id: firstCreated.terminal!.id,
        name: "cwd-one-terminal",
      },
    ]);
  });
});

test.each([3000, 12050])(
  "chunked SDK replay retains requested history for %s printed lines",
  async (count) => {
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const created = await createTerminalInWorkspace(ctx.client, {
      cwd,
      options: {
        command: "/bin/sh",
        args: [
          "-lc",
          `i=1; while [ $i -le ${count} ]; do printf '\\033[31mreplay-%04d界🙂 payload-abcdefghijklmnopqrstuvwxyz0123456789\\033[0m\\n' $i; i=$((i+1)); done; sleep 30`,
        ],
      },
    });
    const id = created.terminal!.id;
    await waitForCondition(
      async () =>
        (await ctx.client.captureTerminal(id)).lines
          .join("\n")
          .includes(`replay-${String(count).padStart(4, "0")}`),
      10000,
    );
    const events: import("@getpaseo/client").TerminalStreamEvent[] = [];
    let end!: () => void;
    const completed = new Promise<void>((resolve) => {
      end = resolve;
    });
    const subscription = ctx.client.observeTerminal(
      id,
      (event) => {
        events.push(event);
        if (event.type === "replay" && event.replay.type === "end") end();
      },
      { restore: { mode: "visible-snapshot", scrollbackLines: 10000 } },
    );
    try {
      await subscription.ready;
      await completed;
      const replay = events.flatMap((event) => (event.type === "replay" ? [event.replay] : []));
      expect(replay[0]).toMatchObject({ type: "begin", retainedHistoryLines: expect.any(Number) });
      expect(replay.at(-1)).toEqual({ type: "end" });
      const chunks = replay.flatMap((event) => (event.type === "data" ? [event.data] : []));
      expect(chunks.every((chunk) => chunk.length <= 65536)).toBe(true);
      const text = Buffer.concat(chunks).toString("utf8");
      const begin = replay[0];
      if (begin?.type !== "begin" || begin.rows === undefined)
        throw new Error("Missing replay dimensions");
      const retained = begin.retainedHistoryLines ?? 0;
      // How much history an engine keeps is checked at the emulator; this checks that replay
      // delivers the history the daemon reports.
      expect(retained).toBeGreaterThan(0);
      expect(retained).toBeLessThanOrEqual(Math.min(10000, count - begin.rows + 1));
      expect(text.match(/replay-\d{4,5}/g)).toHaveLength(
        Math.min(count, retained + begin.rows - 1),
      );
      expect(text).toContain(`replay-${String(count).padStart(4, "0")}界🙂`);
      if (count === 3000) expect(text).toContain("replay-0001界🙂");
      else {
        expect(text).not.toContain("replay-0001");
        expect(chunks.length).toBeGreaterThan(1);
      }
    } finally {
      await subscription.release();
    }
  },
  30000,
);

test.each([false, true])(
  "default SDK observation replays a terminal without waiting for output (quietScreen=%s)",
  async (quietScreen) => {
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const created = await createTerminalInWorkspace(ctx.client, {
      cwd,
      options: {
        command: process.execPath,
        args: [
          "-e",
          `${quietScreen ? 'process.stdout.write("QUIET-SCREEN\\r\\n");' : ""} process.stdin.on("data", data => process.stdout.write("LIVE:" + data)); setInterval(() => {}, 1000);`,
        ],
      },
    });
    const id = created.terminal!.id;
    if (quietScreen)
      await waitForCondition(
        async () => (await ctx.client.captureTerminal(id)).lines.join("").includes("QUIET-SCREEN"),
        10000,
      );
    const events: import("@getpaseo/client").TerminalStreamEvent[] = [];
    const observation = ctx.client.observeTerminal(id, (event) => events.push(event));
    try {
      await observation.ready;
      await waitForCondition(
        () => events.some((event) => event.type === "replay" && event.replay.type === "end"),
        10000,
      );
      const replay = events.flatMap((event) => (event.type === "replay" ? [event.replay] : []));
      const begin = replay[0];
      if (begin?.type !== "begin" || !begin.rows || !begin.cols)
        throw new Error("Missing replay begin geometry");
      expect(replay.at(-1)).toEqual({ type: "end" });
      const terminal = new HeadlessTerminal({
        rows: begin.rows,
        cols: begin.cols,
        allowProposedApi: true,
      });
      try {
        for (const event of replay)
          if (event.type === "data")
            await new Promise<void>((resolve) => terminal.write(event.data, resolve));
        const text = extractStateText(readHeadlessState(terminal));
        expect(text).toBe(quietScreen ? "QUIET-SCREEN" : "");
      } finally {
        terminal.dispose();
      }
      ctx.client.sendTerminalInput(id, { type: "input", data: "next\r" });
      await waitForCondition(
        () =>
          events.some(
            (event) =>
              event.type === "output" && new TextDecoder().decode(event.data).includes("LIVE:next"),
          ),
        10000,
      );
    } finally {
      await observation.release();
    }
  },
  30000,
);

test.each([false, true])(
  "a paused terminal consumer catches up through ANSI replay instead of retaining every output frame (chunked=%s)",
  async (chunked) => {
    const { existsSync } = await import("node:fs");
    const cwd = tmpCwd();
    tempDirs.push(cwd);
    const marker = path.join(cwd, "output-complete");
    const created = await createTerminalInWorkspace(ctx.client, {
      cwd,
      options: {
        command: process.execPath,
        args: [
          "-e",
          `
      const fs = require('node:fs');
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      process.stdin.once('data', () => {
        const chunk = Buffer.alloc(256 * 1024, 120);
        let remaining = 128;
        const write = () => {
          if (remaining-- === 0) { fs.writeFileSync(${JSON.stringify(marker)}, 'done'); return; }
          process.stdout.write(chunk, write);
        };
        write();
      });
    `,
        ],
      },
    });
    const ws = await connectRawWebSocket(ctx.daemon.port, chunked);
    try {
      const slot = await subscribeRawTerminal(ws, created.terminal!.id, "slow-terminal");
      await waitForRawBinaryFrame(
        ws,
        (frame) =>
          frame.slot === slot &&
          frame.opcode ===
            (chunked ? TerminalStreamOpcode.ReplayEnd : TerminalStreamOpcode.Restore),
      );
      const capture = startTerminalOutputCapture(ws, slot);
      try {
        ws.pause();
        sendRawTerminalInput(ws, slot, "go\n");
        await waitForCondition(() => existsSync(marker), 20000);
        ws.resume();
        await waitForCondition(() => capture.snapshotCount > 0, 10000);
        expect(ws.readyState).toBe(WebSocket.OPEN);
        expect(capture.frames.reduce((total, frame) => total + frame.payloadBytes, 0)).toBeLessThan(
          32 * 1024 * 1024,
        );
      } finally {
        ws.resume();
        capture.stop();
      }
    } finally {
      await closeWebSocket(ws);
    }
  },
  40000,
);
