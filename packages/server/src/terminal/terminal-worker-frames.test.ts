import { describe, expect, it } from "vitest";
import { serialize as v8Serialize } from "node:v8";
import {
  encodeFrame,
  FrameDecoder,
  frameCodecForProtocolVersion,
  LEGACY_V8_FRAME_CODEC,
  NEUTRAL_FRAME_CODEC,
  NEUTRAL_FRAME_PROTOCOL_VERSION,
  TerminalWorkerFrameError,
} from "./terminal-worker-frames.js";
import type {
  TerminalWorkerEvent,
  TerminalWorkerHello,
  TerminalWorkerHelloAck,
  TerminalWorkerRequest,
  TerminalWorkerResponse,
} from "./terminal-worker-protocol.js";

function frameWithLength(payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

describe("terminal-worker-frames neutral codec", () => {
  it("selects legacy v8 codec for protocol <= 9 and neutral codec for protocol >= 10", () => {
    expect(NEUTRAL_FRAME_PROTOCOL_VERSION).toBe(10);
    expect(frameCodecForProtocolVersion(0).kind).toBe("v8");
    expect(frameCodecForProtocolVersion(7).kind).toBe("v8");
    expect(frameCodecForProtocolVersion(8).kind).toBe("v8");
    expect(frameCodecForProtocolVersion(9).kind).toBe("v8");
    expect(frameCodecForProtocolVersion(10).kind).toBe("neutral");
    expect(frameCodecForProtocolVersion(11).kind).toBe("neutral");
    expect(frameCodecForProtocolVersion("11").kind).toBe("neutral");
    expect(frameCodecForProtocolVersion(undefined).kind).toBe("neutral");
  });

  it("round-trips every protocol message type through the neutral codec", () => {
    const activity = {
      state: "attention" as const,
      attentionReason: "needs_input" as const,
      changedAt: 1735400000000,
    };
    const defaultColors = {
      foreground: "#fafafa",
      background: "#181b1a",
      cursor: "#00ffaa",
    };
    const terminalInfo = {
      id: "term-1",
      name: "Shell",
      cwd: "/tmp/project",
      workspaceId: "ws-1",
      title: "vim",
      activity,
    };
    const terminalState = {
      createdAt: "2026-12-28T00:00:00.000Z",
      rows: 24,
      cols: 80,
      hasOutput: true,
      title: "vim",
      defaultColors,
    };

    const messages: Array<
      | TerminalWorkerHello
      | TerminalWorkerHelloAck
      | TerminalWorkerRequest
      | TerminalWorkerResponse
      | TerminalWorkerEvent
    > = [
      { type: "hello", secret: "s3cr3t", protocolVersion: 10 },
      { type: "helloAck", pid: 4242, protocolVersion: 10 },
      {
        type: "createTerminal",
        requestId: "r-create",
        options: {
          id: "term-1",
          cwd: "/tmp/project",
          workspaceId: "ws-1",
          name: "Shell",
          title: "Initial",
          env: { FOO: "bar" },
          defaultColors,
          command: "/bin/sh",
          args: ["-c", "echo hi"],
          rows: 30,
          cols: 120,
          baseEnv: { PATH: "/usr/bin" },
          paseoCliPath: "/usr/local/bin/paseo",
        },
      },
      { type: "registerCwdEnv", requestId: "r-env", cwd: "/tmp/project", env: { A: "1" } },
      { type: "setActivity", requestId: "r-act", terminalId: "term-1", state: "working" },
      { type: "setTitle", requestId: "r-title", terminalId: "term-1", title: "Renamed" },
      { type: "clearAttention", requestId: "r-clear", terminalId: "term-1" },
      { type: "killTerminal", requestId: "r-kill", terminalId: "term-1" },
      {
        type: "killTerminalAndWait",
        requestId: "r-kill-wait",
        terminalId: "term-1",
        options: { gracefulTimeoutMs: 500, forceTimeoutMs: 1000 },
      },
      {
        type: "replayTerminal",
        requestId: "r-replay",
        terminalId: "term-1",
        options: { scrollbackLines: 5000 },
      },
      {
        type: "captureTerminal",
        requestId: "r-cap",
        terminalId: "term-1",
        start: 0,
        end: 20,
        stripAnsi: true,
      },
      { type: "listTerminals", requestId: "r-list" },
      { type: "shutdown", requestId: "r-shut" },
      {
        type: "send",
        requestId: "r-in",
        terminalId: "term-1",
        message: { type: "input", data: "ls -la\r" },
      },
      {
        type: "send",
        requestId: "r-resize",
        terminalId: "term-1",
        message: { type: "resize", rows: 40, cols: 160 },
      },
      {
        type: "send",
        requestId: "r-mouse",
        terminalId: "term-1",
        message: { type: "mouse", row: 1, col: 2, button: 0, action: "down" },
      },
      {
        type: "send",
        requestId: "r-palette",
        terminalId: "term-1",
        message: { type: "palette", defaultColors },
      },
      { type: "response", requestId: "r-ok", ok: true },
      {
        type: "response",
        requestId: "r-list",
        ok: true,
        result: [{ terminal: terminalInfo, state: terminalState, replayPreamble: "\x1b[?2004h" }],
      },
      { type: "response", requestId: "r-err", ok: false, error: "boom" },
      {
        type: "terminalReplay",
        requestId: "r-replay",
        event: {
          type: "begin",
          metadata: {
            rows: 24,
            cols: 80,
            retainedHistoryLines: 120,
            revision: 7,
            replayPreamble: "\x1b[?1049h",
          },
        },
      },
      {
        type: "terminalReplay",
        requestId: "r-replay",
        event: { type: "data", data: new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0x00, 0xff]) },
      },
      { type: "terminalReplay", requestId: "r-replay", event: { type: "end" } },
      { type: "terminalCreated", terminal: terminalInfo, state: terminalState },
      {
        type: "terminalMessage",
        terminalId: "term-1",
        message: { type: "output", data: "hello 🌊\r\n", revision: 42 },
        replayPreamble: "",
      },
      {
        type: "terminalMessage",
        terminalId: "term-1",
        message: { type: "snapshotReady", revision: 42, replayPreamble: "" },
        replayPreamble: "",
      },
      {
        type: "terminalMessage",
        terminalId: "term-1",
        message: { type: "titleChange", title: "zsh" },
        replayPreamble: "",
      },
      {
        type: "terminalExit",
        terminalId: "term-1",
        info: { exitCode: 0, signal: null, lastOutputLines: ["done"] },
      },
      { type: "terminalTitleChange", terminalId: "term-1", title: "zsh" },
      { type: "terminalCommandFinished", terminalId: "term-1", info: { exitCode: 0 } },
      {
        type: "terminalActivityChange",
        terminalId: "term-1",
        activity,
        previous: null,
      },
    ];

    const decoder = new FrameDecoder(NEUTRAL_FRAME_CODEC);
    for (const message of messages) {
      const encoded = encodeFrame(message, NEUTRAL_FRAME_CODEC);
      const isBinaryReplay = message.type === "terminalReplay" && message.event.type === "data";
      expect(encoded[4]).toBe(isBinaryReplay ? 0x02 : 0x01);
      const decoded = decoder.push(encoded);
      expect(decoded).toHaveLength(1);
      expect(decoded[0]).toEqual(message);
    }
  });

  it("handles empty, large, offset subarray, and multi-chunk Uint8Array replay frames without base64 inflation", () => {
    const emptyChunk: TerminalWorkerEvent = {
      type: "terminalReplay",
      requestId: "req-empty",
      event: { type: "data", data: new Uint8Array(0) },
    };

    const backing = new Uint8Array(128 * 1024 + 17);
    for (let i = 0; i < backing.length; i++) backing[i] = i & 0xff;
    // Subarray with non-zero byteOffset, mirroring createTerminalReplay().
    const largeSlice = backing.subarray(11, 11 + 128 * 1024);
    const largeChunk: TerminalWorkerEvent = {
      type: "terminalReplay",
      requestId: "req-large",
      event: { type: "data", data: largeSlice },
    };

    const emptyFrame = encodeFrame(emptyChunk, NEUTRAL_FRAME_CODEC);
    const largeFrame = encodeFrame(largeChunk, NEUTRAL_FRAME_CODEC);

    // Raw binary framing overhead is tiny (< 128 bytes), never base64's ~33% expansion.
    expect(largeFrame.length).toBeLessThan(largeSlice.byteLength + 128);

    const combined = Buffer.concat([emptyFrame, largeFrame]);
    const decoder = new FrameDecoder(NEUTRAL_FRAME_CODEC);
    const decoded: unknown[] = [];
    // Feed in uneven chunks across header/payload/binary boundaries.
    for (let offset = 0; offset < combined.length; offset += 777) {
      decoded.push(...decoder.push(combined.subarray(offset, offset + 777)));
    }
    expect(decoded).toHaveLength(2);

    const decodedEmpty = decoded[0] as Extract<TerminalWorkerEvent, { type: "terminalReplay" }>;
    expect(decodedEmpty.event.type).toBe("data");
    if (decodedEmpty.event.type === "data") {
      expect(decodedEmpty.event.data).toBeInstanceOf(Uint8Array);
      expect(decodedEmpty.event.data.byteLength).toBe(0);
    }

    const decodedLarge = decoded[1] as Extract<TerminalWorkerEvent, { type: "terminalReplay" }>;
    expect(decodedLarge.event.type).toBe("data");
    if (decodedLarge.event.type === "data") {
      expect(decodedLarge.event.data).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(decodedLarge.event.data)).toBe(false);
      expect(decodedLarge.event.data.byteOffset).toBe(0);
      expect(decodedLarge.event.data.buffer.byteLength).toBe(largeSlice.byteLength);
      expect(decodedLarge.event.data).toEqual(largeSlice);
    }
  });

  it("matches golden cross-runtime byte vectors for tag 0x01 and tag 0x02", () => {
    const jsonMessage: TerminalWorkerHello = {
      type: "hello",
      secret: "abc",
      protocolVersion: 10,
    };
    const jsonText = '{"type":"hello","secret":"abc","protocolVersion":10}';
    const jsonBytes = Buffer.from(jsonText, "utf8");
    const expectedJsonFrame = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 1 + jsonBytes.length]),
      Buffer.from([0x01]),
      jsonBytes,
    ]);
    expect(encodeFrame(jsonMessage, NEUTRAL_FRAME_CODEC).equals(expectedJsonFrame)).toBe(true);
    expect(new FrameDecoder(NEUTRAL_FRAME_CODEC).push(expectedJsonFrame)).toEqual([jsonMessage]);

    const binaryMessage: TerminalWorkerEvent = {
      type: "terminalReplay",
      requestId: "r1",
      event: { type: "data", data: new Uint8Array([0x00, 0x1b, 0x5b, 0xff]) },
    };
    const headerText = '{"type":"terminalReplay","requestId":"r1","event":{"type":"data"}}';
    const headerBytes = Buffer.from(headerText, "utf8");
    const rawBytes = Buffer.from([0x00, 0x1b, 0x5b, 0xff]);
    const expectedBinaryFrame = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 1 + 4 + headerBytes.length + rawBytes.length]),
      Buffer.from([0x02]),
      Buffer.from([0x00, 0x00, 0x00, headerBytes.length]),
      headerBytes,
      rawBytes,
    ]);
    expect(encodeFrame(binaryMessage, NEUTRAL_FRAME_CODEC).equals(expectedBinaryFrame)).toBe(true);
    expect(new FrameDecoder(NEUTRAL_FRAME_CODEC).push(expectedBinaryFrame)).toEqual([
      binaryMessage,
    ]);
  });

  it("rejects non-JSON values loudly instead of silently coercing them", () => {
    const circular: Record<string, unknown> = { type: "circular" };
    circular.self = circular;

    const unsupported: unknown[] = [
      undefined,
      { type: "bad", map: new Map([["k", 1]]) },
      { type: "bad", set: new Set([1]) },
      { type: "bad", date: new Date() },
      { type: "bad", regex: /abc/ },
      { type: "bad", big: 1n },
      { type: "bad", bytes: new Uint8Array([1, 2]) },
      { type: "bad", buf: Buffer.from("hi") },
      { type: "bad", num: Number.NaN },
      { type: "bad", num: Number.POSITIVE_INFINITY },
      { type: "bad", arr: [1, undefined, 2] },
      { type: "bad", fn: () => {} },
      circular,
      // Extra field on terminalReplay data frame must not be silently dropped.
      {
        type: "terminalReplay",
        requestId: "r1",
        extra: true,
        event: { type: "data", data: new Uint8Array([1]) },
      },
    ];

    for (const value of unsupported) {
      expect(() => encodeFrame(value, NEUTRAL_FRAME_CODEC)).toThrow(TerminalWorkerFrameError);
    }
  });

  it("rejects empty, oversized, wrong-tag, legacy v8, and malformed binary frames", () => {
    // Empty payload (length = 0)
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(frameWithLength(Buffer.alloc(0))),
    ).toThrow(TerminalWorkerFrameError);

    // Oversized length header
    const oversized = Buffer.alloc(4);
    oversized.writeUInt32BE(256 * 1024 * 1024 + 1, 0);
    expect(() => new FrameDecoder(NEUTRAL_FRAME_CODEC).push(oversized)).toThrow(
      TerminalWorkerFrameError,
    );

    // Legacy v8 bytes (tag 0xFF) fed to neutral decoder
    const v8Frame = frameWithLength(
      v8Serialize({ type: "hello", secret: "x", protocolVersion: 8 }),
    );
    expect(v8Frame[4]).toBe(0xff);
    expect(() => new FrameDecoder(NEUTRAL_FRAME_CODEC).push(v8Frame)).toThrow(
      TerminalWorkerFrameError,
    );

    // Unknown tag byte
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(frameWithLength(Buffer.from([0x03, 0x7b, 0x7d]))),
    ).toThrow(TerminalWorkerFrameError);

    // Malformed JSON under tag 0x01
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(
        frameWithLength(Buffer.concat([Buffer.from([0x01]), Buffer.from("{bad", "utf8")])),
      ),
    ).toThrow(TerminalWorkerFrameError);

    // Invalid UTF-8 byte (0xff) inside a quoted JSON string under tag 0x01 must fail loudly
    // instead of silently turning into U+FFFD replacement text.
    const invalidUtf8Json = Buffer.concat([
      Buffer.from([0x01]),
      Buffer.from('{"type":"send","data":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}', "utf8"),
    ]);
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(frameWithLength(invalidUtf8Json)),
    ).toThrow(TerminalWorkerFrameError);

    // Invalid UTF-8 byte inside a tag 0x02 binary frame JSON header must also fail loudly.
    const invalidUtf8Header = Buffer.concat([
      Buffer.from('{"type":"terminalReplay","requestId":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('","event":{"type":"data"}}', "utf8"),
    ]);
    const invalidUtf8HeaderLen = Buffer.allocUnsafe(4);
    invalidUtf8HeaderLen.writeUInt32BE(invalidUtf8Header.length, 0);
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(
        frameWithLength(
          Buffer.concat([Buffer.from([0x02]), invalidUtf8HeaderLen, invalidUtf8Header]),
        ),
      ),
    ).toThrow(TerminalWorkerFrameError);

    // Truncated tag 0x02 (fewer than 5 bytes)
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(frameWithLength(Buffer.from([0x02, 0x00, 0x01]))),
    ).toThrow(TerminalWorkerFrameError);

    // Tag 0x02 with header length exceeding payload
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(
        frameWithLength(Buffer.from([0x02, 0x00, 0x00, 0x00, 0x10, 0x7b, 0x7d])),
      ),
    ).toThrow(TerminalWorkerFrameError);

    // Tag 0x02 with valid JSON header but wrong envelope shape
    const wrongHeader = Buffer.from('{"type":"other"}', "utf8");
    const wrongHeaderLen = Buffer.allocUnsafe(4);
    wrongHeaderLen.writeUInt32BE(wrongHeader.length, 0);
    expect(() =>
      new FrameDecoder(NEUTRAL_FRAME_CODEC).push(
        frameWithLength(Buffer.concat([Buffer.from([0x02]), wrongHeaderLen, wrongHeader])),
      ),
    ).toThrow(TerminalWorkerFrameError);
  });

  it("preserves legacy v8 encoding and decoding for <= v9 workers", () => {
    const replay: TerminalWorkerEvent = {
      type: "terminalReplay",
      requestId: "r-v8",
      event: { type: "data", data: new Uint8Array([1, 2, 3, 4]) },
    };
    const encoded = encodeFrame(replay, LEGACY_V8_FRAME_CODEC);
    expect(encoded[4]).toBe(0xff);
    expect(new FrameDecoder(LEGACY_V8_FRAME_CODEC).push(encoded)).toEqual([replay]);
  });
});
