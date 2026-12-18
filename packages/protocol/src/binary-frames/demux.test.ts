import { describe, expect, it } from "vitest";

import {
  decodeBinaryFrame,
  encodeHostRouteFrame,
  decodeHostRouteFrame,
  MAX_HOST_ROUTE_ID_BYTES,
  encodeFileTransferFrame,
  encodeTerminalStreamFrame,
  FileTransferOpcode,
  TerminalStreamOpcode,
} from "./index.js";

describe("binary frame demux", () => {
  it("routes terminal frames by opcode", () => {
    expect(
      decodeBinaryFrame(
        encodeTerminalStreamFrame({
          opcode: TerminalStreamOpcode.Input,
          slot: 7,
          payload: "ls",
        }),
      ),
    ).toEqual({
      kind: "terminal",
      frame: {
        opcode: TerminalStreamOpcode.Input,
        slot: 7,
        payload: new TextEncoder().encode("ls"),
      },
    });
  });

  it("routes file-transfer frames by opcode", () => {
    expect(
      decodeBinaryFrame(
        encodeFileTransferFrame({
          opcode: FileTransferOpcode.FileChunk,
          requestId: "req-upload",
          payload: new TextEncoder().encode("hello"),
        }),
      ),
    ).toEqual({
      kind: "file_transfer",
      frame: {
        opcode: FileTransferOpcode.FileChunk,
        requestId: "req-upload",
        payload: new TextEncoder().encode("hello"),
      },
    });
  });

  it("rejects unknown binary opcodes", () => {
    expect(decodeBinaryFrame(new Uint8Array([0xff, 0]))).toBeNull();
  });
});

describe("host route binary framing", () => {
  it("wraps terminal and file frames unchanged and leaves their direct interpretation intact", () => {
    const frames = [
      encodeTerminalStreamFrame({ opcode: TerminalStreamOpcode.Input, slot: 7, payload: "echo" }),
      encodeFileTransferFrame({
        opcode: FileTransferOpcode.FileChunk,
        requestId: "upload",
        payload: new Uint8Array([0, 255, 128, 1]),
      }),
    ];
    for (const payload of frames) {
      const wire = encodeHostRouteFrame("channel", payload);
      const decoded = decodeBinaryFrame(wire);
      expect(decoded).toEqual({ kind: "host_route", frame: { routeId: "channel", payload } });
      expect(wire.subarray(10)).toEqual(payload);
      expect(decodeBinaryFrame(decodeHostRouteFrame(wire)!.payload)).toEqual(
        decodeBinaryFrame(payload),
      );
    }
  });
  it("rejects truncated, oversized identifiers and invalid UTF-8 without throwing", () => {
    for (const bytes of [
      new Uint8Array([0x30]),
      new Uint8Array([0x30, 0, 4, 65]),
      new Uint8Array([0x30, 0, 0]),
      new Uint8Array([0x30, 1, 1]),
      new Uint8Array([0x30, 0, 1, 255]),
    ])
      expect(decodeBinaryFrame(bytes)).toBeNull();
    expect(() =>
      encodeHostRouteFrame("a".repeat(MAX_HOST_ROUTE_ID_BYTES + 1), new Uint8Array()),
    ).toThrow("Invalid host route ID");
  });
});

it.each([
  TerminalStreamOpcode.ReplayBegin,
  TerminalStreamOpcode.ReplayData,
  TerminalStreamOpcode.ReplayEnd,
])("decodes replay opcode %s directly and inside a host route", (opcode) => {
  const payload = new TextEncoder().encode("界 replay");
  const bytes = encodeTerminalStreamFrame({ opcode, slot: 12, payload });
  const expected = { kind: "terminal", frame: { opcode, slot: 12, payload } };
  expect(decodeBinaryFrame(bytes)).toEqual(expected);
  const routed = decodeBinaryFrame(encodeHostRouteFrame("host", bytes));
  expect(routed?.kind).toBe("host_route");
  if (routed?.kind !== "host_route") throw new Error("Missing host route");
  expect(decodeBinaryFrame(routed.frame.payload)).toEqual(expected);
});

describe("binary frame demux and host-route edge cases", () => {
  it("returns null on empty buffer", () => {
    expect(decodeBinaryFrame(new Uint8Array(0))).toBeNull();
    expect(decodeHostRouteFrame(new Uint8Array(0))).toBeNull();
  });

  it("encodes and decodes 256-byte routeId with big-endian u16 length and non-zero byteOffset", () => {
    const routeId = "r".repeat(MAX_HOST_ROUTE_ID_BYTES);
    const payload = new Uint8Array([10, 20, 30]);
    const wire = encodeHostRouteFrame(routeId, payload);
    expect(wire[0]).toBe(0x30);
    // 256 in big-endian u16 is [0x01, 0x00]
    expect(wire[1]).toBe(0x01);
    expect(wire[2]).toBe(0x00);

    // Wrap with non-zero byteOffset to verify subarray indexing
    const padded = new Uint8Array(wire.byteLength + 7);
    padded.set(wire, 5);
    const slice = padded.subarray(5, 5 + wire.byteLength);
    expect(decodeHostRouteFrame(slice)).toEqual({ routeId, payload });
  });

  it("rejects multi-byte UTF-8 routeId exceeding 256 bytes and recovers fatal decoder after invalid UTF-8", () => {
    // 86 * 3 = 258 UTF-8 bytes (> 256), even though string.length === 86 <= 256
    expect(() => encodeHostRouteFrame("界".repeat(86), new Uint8Array())).toThrow(
      "Invalid host route ID",
    );
    // 85 * 3 = 255 UTF-8 bytes (valid)
    const validUtf8 = "界".repeat(85);
    const validWire = encodeHostRouteFrame(validUtf8, new Uint8Array([1, 2]));
    // Trigger fatal UTF-8 decode error first, then verify subsequent valid decode succeeds
    expect(decodeHostRouteFrame(new Uint8Array([0x30, 0, 2, 0xc3, 0x28]))).toBeNull();
    expect(decodeHostRouteFrame(validWire)).toEqual({
      routeId: validUtf8,
      payload: new Uint8Array([1, 2]),
    });
  });
});
