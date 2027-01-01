import { describe, expect, it } from "vitest";

import { TerminalStateSchema } from "../messages.js";
import {
  TerminalStreamOpcode,
  TerminalStreamResizeSchema,
  decodeTerminalResizePayload,
  decodeTerminalSnapshotPayload,
  decodeTerminalStreamFrame,
  encodeTerminalResizePayload,
  encodeTerminalSnapshotPayload,
  encodeTerminalStreamFrame,
} from "./index.js";

const encoder = new TextEncoder();

function decodeResizeViaZod(json: string) {
  const result = TerminalStreamResizeSchema.safeParse(JSON.parse(json));
  return result.success ? result.data : null;
}

function decodeSnapshotViaZod(json: string) {
  const result = TerminalStateSchema.safeParse(JSON.parse(json));
  return result.success ? result.data : null;
}

describe("terminal binary frames", () => {
  it("encodes output frames as opcode plus slot plus payload", () => {
    const payload = encoder.encode("hello");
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
    const malformed = encoder.encode("{");

    expect(decodeTerminalResizePayload(malformed)).toBeNull();
    expect(decodeTerminalSnapshotPayload(malformed)).toBeNull();
  });

  it("rejects invalid resize and snapshot shapes", () => {
    expect(
      decodeTerminalResizePayload(encoder.encode(JSON.stringify({ rows: "24", cols: 80 }))),
    ).toBeNull();
    expect(
      decodeTerminalSnapshotPayload(
        encoder.encode(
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
        encoder.encode(JSON.stringify({ rows: 24, cols: 80, extra: true })),
      ),
    ).toEqual({ rows: 24, cols: 80 });

    const snapshot = decodeTerminalSnapshotPayload(
      encoder.encode(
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

  it("encodes and decodes empty payloads and masks slot to u8", () => {
    const encoded = encodeTerminalStreamFrame({
      opcode: TerminalStreamOpcode.ReplayEnd,
      slot: 0x1ff,
    });
    expect([...encoded]).toEqual([TerminalStreamOpcode.ReplayEnd, 0xff]);
    expect(decodeTerminalStreamFrame(encoded)).toEqual({
      opcode: TerminalStreamOpcode.ReplayEnd,
      slot: 0xff,
      payload: new Uint8Array(0),
    });
    expect(decodeTerminalStreamFrame(new Uint8Array([0x00, 0x01]))).toBeNull();
    expect(decodeTerminalStreamFrame(new Uint8Array([0x09, 0x01]))).toBeNull();
  });

  describe("Zod parity for decodeTerminalResizePayload", () => {
    const cases: Array<[string, string]> = [
      ["valid without intent", JSON.stringify({ rows: 24, cols: 80 })],
      ["valid claim intent", JSON.stringify({ rows: 40, cols: 120, intent: "claim" })],
      ["valid update intent", JSON.stringify({ rows: 1, cols: 1, intent: "update" })],
      [
        "valid max safe integer",
        JSON.stringify({ rows: Number.MAX_SAFE_INTEGER, cols: Number.MAX_SAFE_INTEGER }),
      ],
      [
        "strips unknown keys",
        JSON.stringify({ rows: 24, cols: 80, intent: "claim", extra: 1, nested: { a: true } }),
      ],
      ["rejects zero rows", JSON.stringify({ rows: 0, cols: 80 })],
      ["rejects zero cols", JSON.stringify({ rows: 24, cols: 0 })],
      ["rejects negative rows", JSON.stringify({ rows: -5, cols: 80 })],
      ["rejects negative cols", JSON.stringify({ rows: 24, cols: -1 })],
      ["rejects fractional rows", JSON.stringify({ rows: 24.5, cols: 80 })],
      ["rejects fractional cols", JSON.stringify({ rows: 24, cols: 80.1 })],
      ["rejects unsafe integer rows", '{"rows":9007199254740992,"cols":80}'],
      ["rejects unsafe integer cols", '{"rows":24,"cols":9007199254740992}'],
      ["rejects Infinity rows via JSON overflow", '{"rows":1e309,"cols":80}'],
      ["rejects -Infinity cols via JSON overflow", '{"rows":24,"cols":-1e309}'],
      ["rejects missing rows", JSON.stringify({ cols: 80 })],
      ["rejects missing cols", JSON.stringify({ rows: 24 })],
      ["rejects string rows", JSON.stringify({ rows: "24", cols: 80 })],
      ["rejects null rows", JSON.stringify({ rows: null, cols: 80 })],
      ["rejects invalid intent string", JSON.stringify({ rows: 24, cols: 80, intent: "resize" })],
      ["rejects null intent", JSON.stringify({ rows: 24, cols: 80, intent: null })],
      ["rejects numeric intent", JSON.stringify({ rows: 24, cols: 80, intent: 1 })],
      ["rejects null root", "null"],
      ["rejects array root", "[]"],
      ["rejects primitive root", "42"],
    ];

    it.each(cases)("%s", (_label, json) => {
      const expected = decodeResizeViaZod(json);
      const actual = decodeTerminalResizePayload(encoder.encode(json));
      expect(actual).toEqual(expected);
      if (actual !== null && expected !== null) {
        expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
      }
    });
  });

  describe("Zod parity for decodeTerminalSnapshotPayload", () => {
    const baseState = {
      rows: 2,
      cols: 2,
      grid: [
        [
          {
            char: "A",
            fg: 2,
            bg: 0,
            fgMode: 1,
            bgMode: 1,
            bold: true,
            italic: false,
            underline: true,
            dim: false,
            inverse: true,
            strikethrough: false,
          },
          { char: " " },
        ],
        [{ char: "B", fg: 0xff00aa, fgMode: 2 }, { char: "C" }],
      ],
      scrollback: [[{ char: "S", dim: true }, { char: " " }]],
      cursor: { row: 1, col: 0, hidden: false, style: "bar" as const, blink: true },
      title: "zsh",
      gridWrapped: [false, true],
      scrollbackWrapped: [false],
    };

    const cases: Array<[string, string]> = [
      ["valid full snapshot with all optional fields", JSON.stringify(baseState)],
      [
        "valid minimal snapshot",
        JSON.stringify({
          rows: 0,
          cols: 0,
          grid: [],
          scrollback: [],
          cursor: { row: 0, col: 0 },
        }),
      ],
      [
        "valid cursor styles block and underline",
        JSON.stringify({
          ...baseState,
          cursor: { row: -1.5, col: 2.5, style: "underline" },
        }),
      ],
      [
        "valid cursor style block",
        JSON.stringify({
          ...baseState,
          cursor: { row: 0, col: 0, style: "block" },
        }),
      ],
      [
        "strips unknown keys at top level, cursor, grid cell, and scrollback cell",
        JSON.stringify({
          ...baseState,
          topExtra: 123,
          cursor: { ...baseState.cursor, cursorExtra: "drop" },
          grid: [
            [
              { ...baseState.grid[0]![0], cellExtra: true },
              { char: " ", anotherExtra: [1, 2] },
            ],
            baseState.grid[1],
          ],
          scrollback: [[{ char: "S", dim: true, sbExtra: "x" }, { char: " " }]],
        }),
      ],
      [
        "strips own __proto__ key on cell",
        '{"rows":1,"cols":1,"grid":[[{"char":"A","__proto__":{"polluted":true}}]],"scrollback":[],"cursor":{"row":0,"col":0}}',
      ],
      ["rejects null root", "null"],
      ["rejects array root", "[]"],
      ["rejects missing rows", JSON.stringify({ ...baseState, rows: undefined })],
      ["rejects missing cols", JSON.stringify({ ...baseState, cols: undefined })],
      [
        "rejects non-finite rows",
        '{"rows":1e309,"cols":2,"grid":[],"scrollback":[],"cursor":{"row":0,"col":0}}',
      ],
      [
        "rejects non-finite cols",
        '{"rows":2,"cols":-1e309,"grid":[],"scrollback":[],"cursor":{"row":0,"col":0}}',
      ],
      ["rejects missing cursor", JSON.stringify({ ...baseState, cursor: undefined })],
      ["rejects null cursor", JSON.stringify({ ...baseState, cursor: null })],
      ["rejects array cursor", JSON.stringify({ ...baseState, cursor: [] })],
      [
        "rejects non-finite cursor.row",
        '{"rows":1,"cols":1,"grid":[],"scrollback":[],"cursor":{"row":1e309,"col":0}}',
      ],
      [
        "rejects non-finite cursor.col",
        '{"rows":1,"cols":1,"grid":[],"scrollback":[],"cursor":{"row":0,"col":-1e309}}',
      ],
      [
        "rejects invalid cursor.style",
        JSON.stringify({ ...baseState, cursor: { row: 0, col: 0, style: "beam" } }),
      ],
      [
        "rejects invalid cursor.hidden",
        JSON.stringify({ ...baseState, cursor: { row: 0, col: 0, hidden: 1 } }),
      ],
      [
        "rejects invalid cursor.blink",
        JSON.stringify({ ...baseState, cursor: { row: 0, col: 0, blink: "true" } }),
      ],
      ["rejects non-string title", JSON.stringify({ ...baseState, title: 123 })],
      ["rejects null title", JSON.stringify({ ...baseState, title: null })],
      ["rejects non-array gridWrapped", JSON.stringify({ ...baseState, gridWrapped: true })],
      [
        "rejects non-boolean element in gridWrapped",
        JSON.stringify({ ...baseState, gridWrapped: [true, 0] }),
      ],
      [
        "rejects non-array scrollbackWrapped",
        JSON.stringify({ ...baseState, scrollbackWrapped: {} }),
      ],
      [
        "rejects non-boolean element in scrollbackWrapped",
        JSON.stringify({ ...baseState, scrollbackWrapped: [null] }),
      ],
      ["rejects non-array grid", JSON.stringify({ ...baseState, grid: {} })],
      ["rejects non-array grid row", JSON.stringify({ ...baseState, grid: ["row"] })],
      ["rejects non-array scrollback", JSON.stringify({ ...baseState, scrollback: null })],
      ["rejects non-array scrollback row", JSON.stringify({ ...baseState, scrollback: [null] })],
      ["rejects null cell", JSON.stringify({ ...baseState, grid: [[null]] })],
      ["rejects array cell", JSON.stringify({ ...baseState, grid: [[[]]] })],
      ["rejects cell missing char", JSON.stringify({ ...baseState, grid: [[{ fg: 1 }]] })],
      [
        "rejects cell with non-string char",
        JSON.stringify({ ...baseState, grid: [[{ char: 65 }]] }),
      ],
      [
        "rejects cell with non-finite fg",
        '{"rows":1,"cols":1,"grid":[[{"char":"A","fg":1e309}]],"scrollback":[],"cursor":{"row":0,"col":0}}',
      ],
      [
        "rejects cell with non-number bg",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", bg: "red" }]] }),
      ],
      [
        "rejects cell with null fgMode",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", fgMode: null }]] }),
      ],
      [
        "rejects cell with non-finite bgMode",
        '{"rows":1,"cols":1,"grid":[[{"char":"A","bgMode":-1e309}]],"scrollback":[],"cursor":{"row":0,"col":0}}',
      ],
      [
        "rejects cell with non-boolean bold",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", bold: 1 }]] }),
      ],
      [
        "rejects cell with non-boolean italic",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", italic: "yes" }]] }),
      ],
      [
        "rejects cell with non-boolean underline",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", underline: null }]] }),
      ],
      [
        "rejects cell with non-boolean dim",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", dim: 0 }]] }),
      ],
      [
        "rejects cell with non-boolean inverse",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", inverse: {} }]] }),
      ],
      [
        "rejects cell with non-boolean strikethrough",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", strikethrough: [] }]] }),
      ],
      [
        "rejects invalid cell even when unknown keys are present",
        JSON.stringify({ ...baseState, grid: [[{ char: "A", extra: true, fg: "bad" }]] }),
      ],
      [
        "rejects invalid cell in scrollback",
        JSON.stringify({ ...baseState, scrollback: [[{ char: "S", bold: "no" }]] }),
      ],
    ];

    it.each(cases)("%s", (_label, json) => {
      const expected = decodeSnapshotViaZod(json);
      const actual = decodeTerminalSnapshotPayload(encoder.encode(json));
      expect(actual).toEqual(expected);
      if (actual !== null && expected !== null) {
        expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
        expect(Object.keys(actual.cursor).sort()).toEqual(Object.keys(expected.cursor).sort());
      }
    });
  });
});
