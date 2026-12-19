import { describe, expect, it } from "vitest";

import {
  MAX_TERMINAL_DIMENSION,
  TerminalReplayMetadataSchema,
  TerminalStreamOpcode,
  TerminalStreamResizeSchema,
  decodeTerminalResizePayload,
  decodeTerminalSnapshotPayload,
  decodeTerminalStreamFrame,
  encodeTerminalResizePayload,
  encodeTerminalSnapshotPayload,
  encodeTerminalStreamFrame,
  parseTerminalReplayMetadata,
} from "./index.js";

describe("terminal binary frames", () => {
  it("encodes output frames as opcode plus slot plus payload", () => {
    const payload = new TextEncoder().encode("hello");
    const encoded = encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.Output,
      slot: 7,
      payload,
    });

    expect(encoded[0]).toBe(TerminalStreamOpcode.Output);
    expect(encoded[1]).toBe(7);
    expect(Array.from(encoded.subarray(2))).toEqual(Array.from(payload));

    const decoded = decodeTerminalStreamFrame(encoded);
    expect(decoded).toEqual({
      opcode: TerminalStreamOpcode.Output,
      slot: 7,
      payload,
    });
  });

  it.each(["claim", "update"] as const)("round-trips %s resize payloads", (intent) => {
    const payload = encodeTerminalResizePayload({ rows: 24, cols: 80, intent });

    expect(decodeTerminalResizePayload(payload)).toEqual({ rows: 24, cols: 80, intent });
  });

  it("accepts legacy resize payloads without an intent", () => {
    const payload = encodeTerminalResizePayload({ rows: 24, cols: 80 });

    expect(decodeTerminalResizePayload(payload)).toEqual({ rows: 24, cols: 80 });
  });

  it("round-trips snapshot payloads", () => {
    const state = {
      rows: 1,
      cols: 2,
      grid: [[{ char: "A" }, { char: "B" }]],
      scrollback: [],
      cursor: { row: 0, col: 2 },
    };

    const payload = encodeTerminalSnapshotPayload(state);
    expect(decodeTerminalSnapshotPayload(payload)).toEqual(state);
  });

  it("rejects unknown opcodes", () => {
    expect(decodeTerminalStreamFrame(new Uint8Array([0xff, 0x01, 0x02]))).toBeNull();
  });

  it("rejects frames without a slot byte", () => {
    expect(decodeTerminalStreamFrame(new Uint8Array([TerminalStreamOpcode.Output]))).toBeNull();
  });

  it("rejects malformed JSON payloads", () => {
    const malformed = new TextEncoder().encode("{");

    expect(decodeTerminalResizePayload(malformed)).toBeNull();
    expect(decodeTerminalSnapshotPayload(malformed)).toBeNull();
  });

  it("rejects invalid resize and snapshot shapes", () => {
    expect(
      decodeTerminalResizePayload(
        new TextEncoder().encode(JSON.stringify({ rows: "24", cols: 80 })),
      ),
    ).toBeNull();
    expect(
      decodeTerminalSnapshotPayload(
        new TextEncoder().encode(
          JSON.stringify({
            rows: 1,
            cols: 1,
            grid: [[{ char: "A" }]],
            scrollback: [],
          }),
        ),
      ),
    ).toBeNull();
  });

  it("ignores unknown fields in resize and snapshot payloads", () => {
    // Protocol schemas are non-strict: unknown keys are stripped, not rejected, so a
    // new daemon can add fields without breaking an old client's parse.
    expect(
      decodeTerminalResizePayload(
        new TextEncoder().encode(JSON.stringify({ rows: 24, cols: 80, extra: true })),
      ),
    ).toEqual({ rows: 24, cols: 80 });

    const snapshot = decodeTerminalSnapshotPayload(
      new TextEncoder().encode(
        JSON.stringify({
          rows: 1,
          cols: 1,
          grid: [[{ char: "A", extra: true }]],
          scrollback: [],
          cursor: { row: 0, col: 1 },
        }),
      ),
    );
    expect(snapshot?.grid[0]?.[0]).toEqual({ char: "A" });
  });

  it("pins the exported dimension cap value", () => {
    // Client boundary tables were trimmed on purpose: this literal is the
    // single pin a deliberate cap change must update alongside boundary cases.
    expect(MAX_TERMINAL_DIMENSION).toBe(10_000);
  });

  it("accepts replay metadata at exactly the terminal dimension cap", () => {
    expect(
      parseTerminalReplayMetadata({
        rows: MAX_TERMINAL_DIMENSION,
        cols: MAX_TERMINAL_DIMENSION,
        retainedHistoryLines: 0,
      }),
    ).toEqual({
      rows: MAX_TERMINAL_DIMENSION,
      cols: MAX_TERMINAL_DIMENSION,
      retainedHistoryLines: 0,
    });
    expect(
      TerminalReplayMetadataSchema.safeParse({
        rows: MAX_TERMINAL_DIMENSION,
        cols: MAX_TERMINAL_DIMENSION,
        retainedHistoryLines: 0,
      }).success,
    ).toBe(true);
    expect(
      TerminalStreamResizeSchema.safeParse({
        rows: MAX_TERMINAL_DIMENSION,
        cols: MAX_TERMINAL_DIMENSION,
      }).success,
    ).toBe(true);
    expect(
      decodeTerminalResizePayload(
        encodeTerminalResizePayload({ rows: MAX_TERMINAL_DIMENSION, cols: MAX_TERMINAL_DIMENSION }),
      ),
    ).toEqual({ rows: MAX_TERMINAL_DIMENSION, cols: MAX_TERMINAL_DIMENSION });
  });

  it.each([
    { rows: MAX_TERMINAL_DIMENSION + 1, cols: 80, retainedHistoryLines: 0 },
    { rows: 24, cols: MAX_TERMINAL_DIMENSION + 1, retainedHistoryLines: 0 },
    { rows: 1_000_000_000, cols: 1_000_000_000, retainedHistoryLines: 0 },
    { rows: Number.MAX_SAFE_INTEGER, cols: 80, retainedHistoryLines: 0 },
    { rows: 24, cols: Number.MAX_SAFE_INTEGER, retainedHistoryLines: 0 },
  ])("rejects replay metadata beyond the dimension cap: %j", (metadata) => {
    expect(parseTerminalReplayMetadata(metadata)).toBeNull();
    expect(TerminalReplayMetadataSchema.safeParse(metadata).success).toBe(false);
  });

  it.each([
    { rows: MAX_TERMINAL_DIMENSION + 1, cols: 80 },
    { rows: 24, cols: MAX_TERMINAL_DIMENSION + 1 },
    { rows: 1_000_000_000, cols: 80 },
    { rows: 24, cols: Number.MAX_SAFE_INTEGER },
  ])("rejects resize dimensions beyond the cap: %j", (resize) => {
    expect(TerminalStreamResizeSchema.safeParse(resize).success).toBe(false);
    expect(
      decodeTerminalResizePayload(new TextEncoder().encode(JSON.stringify(resize))),
    ).toBeNull();
  });

  it("still rejects zero, negative and fractional dimensions", () => {
    expect(parseTerminalReplayMetadata({ rows: 0, cols: 80, retainedHistoryLines: 0 })).toBeNull();
    expect(parseTerminalReplayMetadata({ rows: 24, cols: -1, retainedHistoryLines: 0 })).toBeNull();
    expect(
      parseTerminalReplayMetadata({ rows: 24.5, cols: 80, retainedHistoryLines: 0 }),
    ).toBeNull();
    expect(TerminalStreamResizeSchema.safeParse({ rows: 0, cols: 80 }).success).toBe(false);
  });

  it("leaves retainedHistoryLines semantics unchanged at sane dimensions", () => {
    expect(
      parseTerminalReplayMetadata({
        rows: 24,
        cols: 80,
        retainedHistoryLines: Number.MAX_SAFE_INTEGER,
      }),
    ).toEqual({ rows: 24, cols: 80, retainedHistoryLines: Number.MAX_SAFE_INTEGER });
  });
});
