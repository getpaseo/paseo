import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  FRAME_CODEC_DEFLATE_RAW,
  FrameTransport,
  FrameTransportProtocolError,
  type TransportFrame,
} from "@getpaseo/protocol/frame-transport";
import {
  createNativeDeflateRawCodec,
  getNativeBase64Decoder,
  type PaseoDesktopCompressionModule,
} from "./index.gpui";

interface RecordedCall {
  op: "deflate" | "inflate";
  input: ArrayBuffer;
  byteLength: number;
  maxOutputBytes?: number;
}

function createFakeNativeCompression(): {
  nativeModule: PaseoDesktopCompressionModule;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const nativeModule: PaseoDesktopCompressionModule = {
    async deflateRaw(input: ArrayBuffer): Promise<ArrayBuffer> {
      if (!(input instanceof ArrayBuffer)) {
        throw new TypeError("deflateRaw expects an ArrayBuffer");
      }
      calls.push({ op: "deflate", input, byteLength: input.byteLength });
      const compressed = deflateRawSync(new Uint8Array(input));
      return compressed.buffer.slice(
        compressed.byteOffset,
        compressed.byteOffset + compressed.byteLength,
      ) as ArrayBuffer;
    },
    async inflateRaw(input: ArrayBuffer, maxOutputBytes: number): Promise<ArrayBuffer> {
      if (!(input instanceof ArrayBuffer)) {
        throw new TypeError("inflateRaw expects an ArrayBuffer");
      }
      calls.push({ op: "inflate", input, byteLength: input.byteLength, maxOutputBytes });
      if (
        !Number.isFinite(maxOutputBytes) ||
        maxOutputBytes < 0 ||
        !Number.isInteger(maxOutputBytes)
      ) {
        throw new Error("Invalid maxOutputBytes");
      }
      const inflated = inflateRawSync(new Uint8Array(input), {
        maxOutputLength: maxOutputBytes,
      });
      return inflated.buffer.slice(
        inflated.byteOffset,
        inflated.byteOffset + inflated.byteLength,
      ) as ArrayBuffer;
    },
  };
  return { nativeModule, calls };
}

describe("paseo-compression (GPUI)", () => {
  it("disables the mobile PaseoCompression base64 bridge on GPUI", () => {
    expect(getNativeBase64Decoder()).toBeNull();
  });

  it("returns null when the native compression methods are absent or incomplete", () => {
    const { nativeModule } = createFakeNativeCompression();
    expect(createNativeDeflateRawCodec(undefined, null)).toBeNull();
    expect(createNativeDeflateRawCodec(undefined, {})).toBeNull();
    expect(
      createNativeDeflateRawCodec(undefined, { deflateRaw: nativeModule.deflateRaw }),
    ).toBeNull();
    expect(
      createNativeDeflateRawCodec(undefined, { inflateRaw: nativeModule.inflateRaw }),
    ).toBeNull();
  });

  it("slices non-zero Uint8Array views before calling NativePaseoDesktop", async () => {
    const { nativeModule, calls } = createFakeNativeCompression();
    const codec = createNativeDeflateRawCodec(undefined, nativeModule);
    expect(codec).not.toBeNull();
    expect(codec!.id).toBe(FRAME_CODEC_DEFLATE_RAW);

    const payload = new TextEncoder().encode("paseo-gpui-offset-slice-payload".repeat(16));
    const backingEncode = new Uint8Array(payload.byteLength + 23);
    backingEncode.fill(0xaa);
    backingEncode.set(payload, 9);
    const encodeView = backingEncode.subarray(9, 9 + payload.byteLength);
    expect(encodeView.byteOffset).toBe(9);

    const encoded = await codec!.encode(encodeView);
    expect(calls[0]?.op).toBe("deflate");
    expect(calls[0]?.byteLength).toBe(payload.byteLength);
    expect(calls[0]?.input.byteLength).toBe(payload.byteLength);

    const backingDecode = new Uint8Array(encoded.byteLength + 17);
    backingDecode.fill(0x55);
    backingDecode.set(encoded, 7);
    const decodeView = backingDecode.subarray(7, 7 + encoded.byteLength);
    expect(decodeView.byteOffset).toBe(7);

    const decoded = await codec!.decode(decodeView, payload.byteLength);
    expect(calls[1]?.op).toBe("inflate");
    expect(calls[1]?.byteLength).toBe(encoded.byteLength);
    expect(calls[1]?.input.byteLength).toBe(encoded.byteLength);
    expect(calls[1]?.maxOutputBytes).toBe(payload.byteLength);
    expect(decoded).toEqual(payload);
  });

  it("round-trips text and binary payloads through the real FrameTransport envelope", async () => {
    const { nativeModule, calls } = createFakeNativeCompression();
    const codec = createNativeDeflateRawCodec(undefined, nativeModule)!;

    const sent: TransportFrame[] = [];
    const delivered: TransportFrame[] = [];
    const protocolErrors: FrameTransportProtocolError[] = [];

    const transport = new FrameTransport({
      frameBytes: 512 * 1024,
      send: (frame) => {
        sent.push(frame);
      },
      deliver: (frame) => {
        delivered.push(frame);
      },
      onProtocolError: (err) => {
        protocolErrors.push(err);
      },
    });
    transport.enabled = true;
    transport.codec = codec;

    const largeText = JSON.stringify({
      type: "timeline",
      items: Array.from({ length: 120 }, (_, i) => ({
        id: `msg_${i}`,
        text: "Repeated relay timeline message payload for compression verification.",
      })),
    });
    await transport.send(largeText);
    expect(sent).toHaveLength(1);
    const wireText = sent[0]!;
    expect(wireText).toBeInstanceOf(Uint8Array);
    expect((wireText as Uint8Array).byteLength).toBeLessThan(largeText.length);
    // Single-frame encoded envelope passes frame.subarray(4) (non-zero byteOffset) to codec.decode.
    await transport.receive(wireText);
    await transport.flushInbound();

    const largeBinary = new Uint8Array(64 * 1024);
    for (let i = 0; i < largeBinary.length; i++) {
      largeBinary[i] = i % 16;
    }
    await transport.send(largeBinary);
    expect(sent).toHaveLength(2);
    const wireBinary = sent[1]!;
    expect(wireBinary).toBeInstanceOf(Uint8Array);
    expect((wireBinary as Uint8Array).byteLength).toBeLessThan(largeBinary.byteLength);
    await transport.receive(wireBinary);
    await transport.flushInbound();

    expect(protocolErrors).toEqual([]);
    expect(delivered[0]).toBe(largeText);
    expect(delivered[1]).toEqual(largeBinary);

    const inflateCalls = calls.filter((c) => c.op === "inflate");
    expect(inflateCalls).toHaveLength(2);
    expect(inflateCalls[0]?.byteLength).toBe((wireText as Uint8Array).byteLength - 4);
    expect(inflateCalls[1]?.byteLength).toBe((wireBinary as Uint8Array).byteLength - 4);
  });

  it("propagates bomb-limit rejections from inflateRaw through FrameTransport", async () => {
    const { nativeModule } = createFakeNativeCompression();
    const codec = createNativeDeflateRawCodec(undefined, nativeModule)!;
    const protocolErrors: FrameTransportProtocolError[] = [];
    const delivered: TransportFrame[] = [];

    const transport = new FrameTransport({
      frameBytes: 512 * 1024,
      maxMessageBytes: 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
      onProtocolError: (err) => protocolErrors.push(err),
    });
    transport.enabled = true;
    transport.codec = codec;

    const bombCompressed = deflateRawSync(new Uint8Array(64 * 1024));
    const wire = new Uint8Array(4 + bombCompressed.byteLength);
    wire.set([0x31, 1, 1, 7]); // OPCODE, VERSION=1, kind=binary, START|END|ENCODED
    wire.set(bombCompressed, 4);

    await transport.receive(wire);
    await transport.flushInbound();

    expect(delivered).toEqual([]);
    expect(protocolErrors).toHaveLength(1);
    expect(protocolErrors[0]).toBeInstanceOf(FrameTransportProtocolError);
  });
});
