import { randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FRAME_COMPRESSION_MIN_BYTES,
  FRAME_CODEC_DEFLATE_RAW,
  FrameTransport,
  FrameTransportProtocolError,
  selectFrameCodec,
  type FrameCodec,
} from "./frame-transport.js";
import {
  DEFAULT_NODE_ASYNC_CODEC_THRESHOLD_BYTES,
  createNodeDeflateRawCodec,
} from "./node-frame-codec.js";
import { createWebDeflateRawCodec } from "./web-frame-codec.js";
import { encodeHostRouteFrame } from "./binary-frames/host-route.js";

function createDelayedCodec(
  base: FrameCodec,
  encodeDelayMs: number,
  decodeDelayMs: number,
): FrameCodec {
  return {
    id: base.id,
    async encode(input) {
      if (encodeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, encodeDelayMs));
      return await base.encode(input);
    },
    async decode(input, maxOutputBytes) {
      if (decodeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, decodeDelayMs));
      return await base.decode(input, maxOutputBytes);
    },
  };
}

function encodedTextFrame(text: string): Uint8Array {
  const encoded = deflateRawSync(new TextEncoder().encode(text));
  const wire = new Uint8Array(4 + encoded.byteLength);
  wire.set([0x31, 1, 0, 0x07]);
  wire.set(encoded, 4);
  return wire;
}

describe("selectFrameCodec", () => {
  it("picks the first server-preferred codec shared with the local codecs", () => {
    const deflate = createNodeDeflateRawCodec();
    const fakeZstd: FrameCodec = {
      id: "zstd",
      encode: (b) => b,
      decode: (b) => b,
    };

    expect(selectFrameCodec(["deflate-raw"], [deflate])?.id).toBe("deflate-raw");
    expect(selectFrameCodec(["zstd", "deflate-raw"], [deflate, fakeZstd])?.id).toBe("zstd");
    expect(selectFrameCodec(["deflate-raw", "zstd"], [fakeZstd, deflate])?.id).toBe("deflate-raw");
    expect(selectFrameCodec(["brotli"], [deflate])).toBeUndefined();
    expect(selectFrameCodec(undefined, [deflate])).toBeUndefined();
    expect(selectFrameCodec(["deflate-raw"], undefined)).toBeUndefined();
  });
});

describe("FrameTransport compression and framing", () => {
  it("leaves small frames (< 1024 B) and hello uncompressed without invoking codec", async () => {
    let encodeCalls = 0;
    const base = createNodeDeflateRawCodec();
    const spyCodec: FrameCodec = {
      id: base.id,
      encode(input) {
        encodeCalls++;
        return base.encode(input);
      },
      decode: (input, max) => base.decode(input, max),
    };

    const delivered: (string | Uint8Array)[] = [];
    const wireFrames: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        wireFrames.push(frame);
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;
    sender.codec = receiver.codec = spyCodec;

    const hello = JSON.stringify({
      type: "hello",
      clientId: "c1",
      clientType: "cli",
      protocolVersion: 1,
      auth: { kind: "password", password: "super-secret-password" },
    });
    const small = "a".repeat(DEFAULT_FRAME_COMPRESSION_MIN_BYTES - 1);

    await sender.send(hello);
    await sender.send(small);

    expect(encodeCalls).toBe(0);
    expect(wireFrames).toEqual([hello, small]);
    expect(delivered).toEqual([hello, small]);
  });

  it("compresses text and binary frames >= 1024 B and interoperates across Node and Web codecs", async () => {
    const nodeCodec = createNodeDeflateRawCodec();
    const webCodec = createWebDeflateRawCodec();
    expect(webCodec).not.toBeNull();

    const pairs: Array<[string, FrameCodec, FrameCodec]> = [
      ["node -> node", nodeCodec, nodeCodec],
      ["node -> web", nodeCodec, webCodec!],
      ["web -> node", webCodec!, nodeCodec],
      ["web -> web", webCodec!, webCodec!],
    ];

    for (const [_label, sendCodec, recvCodec] of pairs) {
      const delivered: (string | Uint8Array)[] = [];
      const wireFrames: (string | Uint8Array)[] = [];
      const receiver = new FrameTransport({
        frameBytes: 64 * 1024,
        send: () => {},
        deliver: (frame) => delivered.push(frame),
      });
      const sender = new FrameTransport({
        frameBytes: 64 * 1024,
        send: (frame) => {
          wireFrames.push(frame);
          receiver.receive(frame);
        },
        deliver: () => {},
      });
      sender.enabled = receiver.enabled = true;
      sender.codec = sendCodec;
      receiver.codec = recvCodec;

      const text = JSON.stringify({
        type: "session",
        message: {
          type: "assistant_message",
          text: "🌍 Paseo frame compression test ".repeat(200),
        },
      });
      const binary = new Uint8Array(8192);
      for (let i = 0; i < binary.length; i++) binary[i] = i % 16;

      await sender.send(text);
      await sender.send(binary);
      // Wait for async receiver decode queue to flush
      await receiver.flushInbound();

      expect(delivered).toEqual([text, binary]);
      expect(wireFrames).toHaveLength(2);
      expect(wireFrames[0]).toBeInstanceOf(Uint8Array);
      const wire0 = wireFrames[0] as Uint8Array;
      expect(wire0[0]).toBe(0x31);
      expect(wire0[1]).toBe(1);
      expect(wire0[2]).toBe(0); // text
      expect(wire0[3]).toBe(0x07); // START | END | ENCODED
      expect(wire0.byteLength).toBeLessThan(text.length / 4);

      const wire1 = wireFrames[1] as Uint8Array;
      expect(wire1[0]).toBe(0x31);
      expect(wire1[2]).toBe(1); // binary
      expect(wire1[3]).toBe(0x07);
      expect(wire1.byteLength).toBeLessThan(binary.byteLength / 4);
    }
  });

  it("sends incompressible frames uncompressed without 0x31 wrapper when compressed output is not smaller", async () => {
    const codec = createNodeDeflateRawCodec();
    const delivered: (string | Uint8Array)[] = [];
    const wireFrames: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        wireFrames.push(frame);
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;
    sender.codec = receiver.codec = codec;

    const randomPayload = new Uint8Array(randomBytes(8192));
    // Avoid accidental 0x31 first byte collision check — test exact raw fallthrough
    if (randomPayload[0] === 0x31) randomPayload[0] = 0x32;

    await sender.send(randomPayload);

    expect(wireFrames).toHaveLength(1);
    expect(wireFrames[0]).toEqual(randomPayload);
    expect(delivered).toEqual([randomPayload]);
  });

  it("forwards a routed frame that already carries a compressed frame without compressing it again", async () => {
    const base = createNodeDeflateRawCodec();
    const encodedInputs: Uint8Array[] = [];
    const spyCodec: FrameCodec = {
      id: base.id,
      encode(input) {
        encodedInputs.push(input);
        return base.encode(input);
      },
      decode: (input, max) => base.decode(input, max),
    };
    const wireFrames: (string | Uint8Array)[] = [];
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        wireFrames.push(frame);
      },
      deliver: () => {},
    });
    sender.enabled = true;
    sender.codec = spyCodec;
    const text = Array.from(
      { length: 2000 },
      (_, i) => `row-${i}:${((i * 2654435761) >>> 0).toString(36)}`,
    ).join("\n");
    const compressedRoute = encodeHostRouteFrame("route-1", encodedTextFrame(text));
    const rawRoute = encodeHostRouteFrame("route-1", new TextEncoder().encode(text));

    expect(compressedRoute.byteLength).toBeGreaterThan(DEFAULT_FRAME_COMPRESSION_MIN_BYTES);
    await sender.send(compressedRoute);
    await sender.send(rawRoute);

    expect(wireFrames[0]).toEqual(compressedRoute);
    expect(encodedInputs).toEqual([rawRoute]);
    expect((wireFrames[1] as Uint8Array)[0]).toBe(0x31);
  });

  it("is stateless per frame (no cross-frame dictionary leakage)", async () => {
    const codec = createNodeDeflateRawCodec();
    const wireFrames: Uint8Array[] = [];
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        if (frame instanceof Uint8Array) wireFrames.push(frame);
      },
      deliver: () => {},
    });
    sender.enabled = true;
    sender.codec = codec;

    const secret = "SECRET_TOKEN_9f8e7d6c5b4a3210_".repeat(40);
    await sender.send(secret);
    await sender.send(secret);

    expect(wireFrames).toHaveLength(2);
    expect(wireFrames[0]).toEqual(wireFrames[1]);
  });

  it("compresses BEFORE chunking and reassembles multi-chunk compressed frames", async () => {
    const codec = createNodeDeflateRawCodec();
    const delivered: (string | Uint8Array)[] = [];
    const wireFrames: Uint8Array[] = [];
    // Small frameBytes so even compressed payload must be split across multiple chunks
    const receiver = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64,
      send: (frame) => {
        wireFrames.push(frame as Uint8Array);
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;
    sender.codec = receiver.codec = codec;

    // Semi-compressible payload (~2 KB raw -> ~300 B compressed -> ~5 chunks at 64 B)
    const text = Array.from(
      { length: 80 },
      (_, i) => `line-${i}: ${i.toString(36)} value=${i * 7919}`,
    ).join("\n");
    await sender.send(text);
    await receiver.flushInbound();

    expect(delivered).toEqual([text]);
    expect(wireFrames.length).toBeGreaterThan(2);
    expect(wireFrames.every((f) => f.byteLength <= 64)).toBe(true);
    expect(wireFrames[0]![3]).toBe(0x05); // START | ENCODED
    expect(wireFrames[1]![3]).toBe(0x04); // middle | ENCODED
    expect(wireFrames.at(-1)![3]).toBe(0x06); // END | ENCODED
  });

  it("still compresses single frames on unpaced transports (supportsDrain=false)", async () => {
    const codec = createNodeDeflateRawCodec();
    const delivered: (string | Uint8Array)[] = [];
    const wireFrames: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      supportsDrain: false,
      send: (frame) => {
        wireFrames.push(frame);
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;
    sender.codec = receiver.codec = codec;

    const payload = "compressible mobile payload ".repeat(120);
    await sender.send(payload);
    await receiver.flushInbound();

    expect(delivered).toEqual([payload]);
    expect(wireFrames).toHaveLength(1);
    const wire = wireFrames[0] as Uint8Array;
    expect(wire[0]).toBe(0x31);
    expect(wire[3]).toBe(0x07);
    expect(wire.byteLength).toBeLessThan(payload.length / 4);
  });

  it("preserves strict FIFO ordering on both send and receive with async codecs", async () => {
    const asyncCodec = createDelayedCodec(createNodeDeflateRawCodec(), 15, 15);
    const delivered: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;
    sender.codec = receiver.codec = asyncCodec;

    const large1 = "first-large-message ".repeat(100);
    const small2 = "second-small";
    const large3 = "third-large-message ".repeat(100);
    const small4 = "fourth-small";

    await Promise.all([
      sender.send(large1),
      sender.send(small2),
      sender.send(large3),
      sender.send(small4),
    ]);
    await receiver.flushInbound();

    expect(delivered).toEqual([large1, small2, large3, small4]);
  });

  it("flushInbound waits for every received frame, and close drops frames still decoding", async () => {
    const asyncCodec = createDelayedCodec(createNodeDeflateRawCodec(), 0, 15);
    const delivered: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    receiver.enabled = true;
    receiver.codec = asyncCodec;
    const large = "received-before-flush ".repeat(100);

    receiver.receive(encodedTextFrame(large));
    receiver.receive("small-after-large");
    await receiver.flushInbound();
    expect(delivered).toEqual([large, "small-after-large"]);

    // A disposed connection must not deliver stale frames after its owner moved on.
    receiver.receive(encodedTextFrame(large));
    receiver.close();
    receiver.receive("after-close");
    await receiver.flushInbound();
    expect(delivered).toEqual([large, "small-after-large"]);
  });

  it("rejects the receive completion when deliver throws and keeps delivering later frames", async () => {
    const asyncCodec = createDelayedCodec(createNodeDeflateRawCodec(), 0, 15);
    const delivered: (string | Uint8Array)[] = [];
    const consumerError = new Error("consumer failed");
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => {
        if (frame === "throws") throw consumerError;
        delivered.push(frame);
      },
    });
    receiver.enabled = true;
    receiver.codec = asyncCodec;
    const large = "queued-ahead ".repeat(100);

    const first = receiver.receive(encodedTextFrame(large));
    const failing = receiver.receive("throws");
    const after = receiver.receive("after-failure");

    await expect(first).resolves.toBeUndefined();
    await expect(failing).rejects.toBe(consumerError);
    await expect(after).resolves.toBeUndefined();
    expect(delivered).toEqual([large, "after-failure"]);
  });

  it("rejects decompression bombs strictly at maxOutputBytes for both sync (Node) and async (Web) codecs", async () => {
    // 10 MiB of zeros compresses to ~10 KB
    const bombDeflated = new Uint8Array(
      deflateRawSync(Buffer.alloc(10 * 1024 * 1024), { level: 9 }),
    );
    expect(bombDeflated.byteLength).toBeLessThan(20 * 1024);

    const bombFrame = new Uint8Array(4 + bombDeflated.byteLength);
    bombFrame.set([0x31, 1, 0, 0x07]);
    bombFrame.set(bombDeflated, 4);

    // 1. Sync Node codec
    const syncDelivered: unknown[] = [];
    const syncReceiver = new FrameTransport({
      frameBytes: 64 * 1024,
      maxMessageBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => syncDelivered.push(frame),
    });
    syncReceiver.enabled = true;
    syncReceiver.codec = createNodeDeflateRawCodec();

    expect(() => syncReceiver.receive(bombFrame)).toThrow(FrameTransportProtocolError);
    expect(syncDelivered).toEqual([]);
    // Subsequent frames after protocol error must be ignored (transport closed)
    syncReceiver.receive("after-bomb");
    expect(syncDelivered).toEqual([]);

    // 2. Async Web codec
    const webCodec = createWebDeflateRawCodec();
    expect(webCodec).not.toBeNull();
    const asyncDelivered: unknown[] = [];
    const protocolErrors: unknown[] = [];
    const asyncReceiver = new FrameTransport({
      frameBytes: 64 * 1024,
      maxMessageBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => asyncDelivered.push(frame),
      onProtocolError: (err) => protocolErrors.push(err),
    });
    asyncReceiver.enabled = true;
    asyncReceiver.codec = webCodec!;

    asyncReceiver.receive(bombFrame);
    // Queue another valid message immediately behind the bomb — must never be delivered
    asyncReceiver.receive("should-not-deliver");
    await asyncReceiver.flushInbound();

    expect(protocolErrors).toHaveLength(1);
    expect(protocolErrors[0]).toBeInstanceOf(FrameTransportProtocolError);
    expect(asyncDelivered).toEqual([]);
  });

  it("rejects encoded frames when no codec was negotiated or when encoded flag changes mid-chunk", () => {
    const receiver = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: () => {
        throw new Error("Unexpected delivery");
      },
    });
    receiver.enabled = true;
    // No codec negotiated -> ENCODED bit 0x04 must fail closed
    expect(() => receiver.receive(new Uint8Array([0x31, 1, 0, 0x07, 1, 2, 3]))).toThrow(
      FrameTransportProtocolError,
    );

    const receiver2 = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: () => {
        throw new Error("Unexpected delivery");
      },
    });
    receiver2.enabled = true;
    receiver2.codec = createNodeDeflateRawCodec();
    receiver2.receive(new Uint8Array([0x31, 1, 0, 0x05, 1, 2, 3])); // START | ENCODED
    // Second chunk missing ENCODED bit -> must fail
    expect(() => receiver2.receive(new Uint8Array([0x31, 1, 0, 0x02, 4, 5, 6]))).toThrow(
      FrameTransportProtocolError,
    );
  });

  it("falls through to uncompressed frames when peer does not negotiate a codec", async () => {
    const delivered: (string | Uint8Array)[] = [];
    const wireFrames: (string | Uint8Array)[] = [];
    const oldPeer = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    oldPeer.enabled = true; // supports binaryChunkingV1 only, no codec

    const newPeer = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        wireFrames.push(frame);
        oldPeer.receive(frame);
      },
      deliver: () => {},
    });
    newPeer.enabled = true;
    newPeer.codec = selectFrameCodec(undefined, [createNodeDeflateRawCodec()]);

    const payload = "uncompressed fallback payload ".repeat(100);
    await newPeer.send(payload);

    expect(wireFrames).toEqual([payload]);
    expect(delivered).toEqual([payload]);
    expect(FRAME_CODEC_DEFLATE_RAW).toBe("deflate-raw");
  });
});

describe("createNodeDeflateRawCodec sync/async threshold", () => {
  it("uses sync fast path below threshold and async libuv path at or above threshold", async () => {
    expect(DEFAULT_NODE_ASYNC_CODEC_THRESHOLD_BYTES).toBe(256 * 1024);

    const codec = createNodeDeflateRawCodec({ asyncThresholdBytes: 4096 });

    // Below threshold: encode and decode return Uint8Array synchronously
    const smallRaw = new TextEncoder().encode("small-sync-payload ".repeat(100)); // ~1900 B < 4096
    const smallEncoded = codec.encode(smallRaw);
    expect(smallEncoded).toBeInstanceOf(Uint8Array);
    const smallDecoded = codec.decode(smallEncoded as Uint8Array, smallRaw.byteLength);
    expect(smallDecoded).toBeInstanceOf(Uint8Array);
    expect(smallDecoded).toEqual(smallRaw);

    // Callers pass the 100 MiB message cap. Output that fits the threshold still decodes
    // synchronously; only the threshold's worth of output can be produced on the main thread.
    const smallInputLargeCap = codec.decode(smallEncoded as Uint8Array, 100 * 1024 * 1024);
    expect(smallInputLargeCap).toBeInstanceOf(Uint8Array);
    expect(smallInputLargeCap).toEqual(smallRaw);

    // Output beyond the threshold moves to the libuv threadpool under the full cap.
    const highRatioRaw = new Uint8Array(64 * 1024);
    const highRatioEncoded = deflateRawSync(highRatioRaw);
    expect(highRatioEncoded.byteLength).toBeLessThan(4096);
    const highRatioPromise = codec.decode(highRatioEncoded, 100 * 1024 * 1024);
    expect(highRatioPromise).toBeInstanceOf(Promise);
    expect(await highRatioPromise).toEqual(highRatioRaw);
    await expect(codec.decode(highRatioEncoded, 32 * 1024)).rejects.toThrow();

    // Input beyond the threshold also moves off the main thread, even when it inflates to
    // almost nothing: a peer can pad a valid stream with empty stored blocks.
    const emptyStoredBlock = [0x00, 0x00, 0x00, 0xff, 0xff];
    const paddedEncoded = new Uint8Array([
      ...Array.from({ length: 1000 }, () => emptyStoredBlock).flat(),
      0x01,
      0x01,
      0x00,
      0xfe,
      0xff,
      0x41,
    ]);
    expect(paddedEncoded.byteLength).toBeGreaterThan(4096);
    const paddedPromise = codec.decode(paddedEncoded, 100 * 1024 * 1024);
    expect(paddedPromise).toBeInstanceOf(Promise);
    expect(new TextDecoder().decode(await paddedPromise)).toBe("A");

    // At/above threshold for encode: returns a Promise<Uint8Array>
    const largeRaw = new Uint8Array(randomBytes(8192)); // incompressible -> compressed >= 8192 >= 4096
    const largeEncodedPromise = codec.encode(largeRaw);
    expect(largeEncodedPromise).toBeInstanceOf(Promise);
    const largeEncoded = await largeEncodedPromise;
    expect(largeEncoded).toBeInstanceOf(Uint8Array);
    expect(largeEncoded.byteLength).toBeGreaterThanOrEqual(4096);

    // At/above threshold for decode: returns a Promise<Uint8Array>
    const largeDecodedPromise = codec.decode(largeEncoded, largeRaw.byteLength);
    expect(largeDecodedPromise).toBeInstanceOf(Promise);
    const largeDecoded = await largeDecodedPromise;
    expect(largeDecoded).toEqual(largeRaw);

    // Default threshold (256 KiB): multi-MiB frame uses async encode and round-trips cleanly
    const defaultCodec = createNodeDeflateRawCodec();
    const multiMiB = new TextEncoder().encode(
      "multi-mib-daemon-timeline-payload-0123456789abcdef\n".repeat(45_000),
    );
    expect(multiMiB.byteLength).toBeGreaterThan(2 * 1024 * 1024);
    const encodedMultiPromise = defaultCodec.encode(multiMiB);
    expect(encodedMultiPromise).toBeInstanceOf(Promise);
    const encodedMulti = await encodedMultiPromise;
    expect(encodedMulti.byteLength).toBeLessThan(multiMiB.byteLength / 10);
    const decodedMulti = await defaultCodec.decode(encodedMulti, multiMiB.byteLength);
    expect(Buffer.compare(decodedMulti, multiMiB)).toBe(0);
  });

  it("enforces maxOutputBytes bomb protection on the async decode path", async () => {
    // 10 MiB zeros compresses to ~10 KiB; set threshold below compressed size so decode runs async
    const bombDeflated = new Uint8Array(
      deflateRawSync(Buffer.alloc(10 * 1024 * 1024), { level: 9 }),
    );
    expect(bombDeflated.byteLength).toBeGreaterThan(2048);

    const codec = createNodeDeflateRawCodec({ asyncThresholdBytes: 1024 });
    const limit = 64 * 1024;
    const decodePromise = codec.decode(bombDeflated, limit);
    expect(decodePromise).toBeInstanceOf(Promise);
    await expect(decodePromise).rejects.toThrow();

    // Exact boundary succeeds while limit - 1 rejects on async decode
    const exactRaw = new Uint8Array(randomBytes(2048));
    const exactCompressed = await codec.encode(exactRaw);
    expect(exactCompressed.byteLength).toBeGreaterThan(1024);
    const exactDecoded = await codec.decode(exactCompressed, exactRaw.byteLength);
    expect(exactDecoded).toEqual(exactRaw);
    await expect(codec.decode(exactCompressed, exactRaw.byteLength - 1)).rejects.toThrow();

    // End-to-end through FrameTransport: bomb closes transport via onProtocolError and drops queued frames
    const bombFrame = new Uint8Array(4 + bombDeflated.byteLength);
    bombFrame.set([0x31, 1, 0, 0x07]);
    bombFrame.set(bombDeflated, 4);

    const delivered: unknown[] = [];
    const protocolErrors: unknown[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      maxMessageBytes: limit,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
      onProtocolError: (err) => protocolErrors.push(err),
    });
    receiver.enabled = true;
    receiver.codec = codec;

    receiver.receive(bombFrame);
    receiver.receive("must-not-deliver-after-async-bomb");
    await receiver.flushInbound();

    expect(protocolErrors).toHaveLength(1);
    expect(protocolErrors[0]).toBeInstanceOf(FrameTransportProtocolError);
    expect(delivered).toEqual([]);
  });

  it("preserves strict FIFO ordering when mixing async-threshold, sync-threshold, and uncompressed frames", async () => {
    const codec = createNodeDeflateRawCodec({ asyncThresholdBytes: 4096 });
    const delivered: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      send: (frame) => {
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;
    sender.codec = receiver.codec = codec;

    // 1. Large semi-compressible frame (>= 4096 B raw AND >= 4096 B compressed -> async encode + async decode)
    const asyncLarge1 = Array.from(
      { length: 600 },
      (_, i) => `row-${i}:${((i * 2654435761) >>> 0).toString(36)}-${"payload ".repeat(2)}`,
    ).join("\n");
    // 2. Small uncompressed frame (< 1024 B)
    const small2 = "small-uncompressed-2";
    // 3. Medium sync-compressed frame (1024 B <= size < 4096 B)
    const syncMed3 = "medium-sync-frame-3 ".repeat(100);
    // 4. Another large async frame
    const asyncLarge4 = Array.from(
      { length: 650 },
      (_, i) => `item-${i}:${((i * 1597334677) >>> 0).toString(36)}-${"second ".repeat(2)}`,
    ).join("\n");
    // 5. Trailing small frame
    const small5 = "small-uncompressed-5";

    await Promise.all([
      sender.send(asyncLarge1),
      sender.send(small2),
      sender.send(syncMed3),
      sender.send(asyncLarge4),
      sender.send(small5),
    ]);
    await receiver.flushInbound();

    expect(delivered).toEqual([asyncLarge1, small2, syncMed3, asyncLarge4, small5]);
  });

  it("returns undefined on sync receive and a completion promise on async receive for caller backpressure", async () => {
    const delayed = createDelayedCodec(createNodeDeflateRawCodec(), 0, 20);
    const delivered: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    receiver.enabled = true;
    receiver.codec = delayed;

    // Uncompressed frame returns undefined synchronously (zero async overhead)
    expect(receiver.receive("sync-uncompressed")).toBeUndefined();
    expect(delivered).toEqual(["sync-uncompressed"]);

    // Async encoded frame returns a Promise that resolves only after deliver() runs
    const raw = new TextEncoder().encode("async-backpressure-frame ".repeat(80));
    const encoded = deflateRawSync(raw);
    const wire = new Uint8Array(4 + encoded.byteLength);
    wire.set([0x31, 1, 0, 0x07]);
    wire.set(encoded, 4);

    const completion = receiver.receive(wire);
    expect(completion).toBeInstanceOf(Promise);
    expect(delivered).toHaveLength(1);
    await completion;
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toBe(new TextDecoder().decode(raw));
  });

  it("slices Web DecompressionStream input into <= 1 KiB chunks and rejects oversized payloads", async () => {
    // 20 MiB zeros compresses to ~20 KiB (~20 slices of 1 KiB); cap at 64 KiB must reject.
    const bombDeflated = new Uint8Array(
      deflateRawSync(Buffer.alloc(20 * 1024 * 1024), { level: 9 }),
    );
    expect(bombDeflated.byteLength).toBeGreaterThan(10 * 1024);

    // Inject an instrumented wrapper around the real DecompressionStream (no global mutation).
    const RealDecompressionStream = globalThis.DecompressionStream;
    let maxSingleWriteBytes = 0;
    let writeCount = 0;
    class SliceMeasuringDecompressionStream {
      readonly readable: ReadableStream<Uint8Array>;
      readonly writable: WritableStream<Uint8Array>;
      constructor(format: "deflate-raw") {
        const inner = new RealDecompressionStream(format);
        const writer = inner.writable.getWriter();
        this.readable = inner.readable;
        this.writable = new WritableStream<Uint8Array>({
          write(chunk) {
            writeCount += 1;
            if (chunk.byteLength > maxSingleWriteBytes) maxSingleWriteBytes = chunk.byteLength;
            return writer.write(chunk);
          },
          close: () => writer.close(),
          abort: (reason) => writer.abort(reason),
        });
      }
    }

    const webCodec = createWebDeflateRawCodec({
      DecompressionStream: SliceMeasuringDecompressionStream,
    });
    expect(webCodec).not.toBeNull();
    await expect(webCodec!.decode(bombDeflated, 64 * 1024)).rejects.toThrow(/exceeded limit/);
    expect(writeCount).toBeGreaterThan(0);
    expect(maxSingleWriteBytes).toBeLessThanOrEqual(1024);
  });
});

describe("FrameTransport chunking, routing, and protocol error equivalence", () => {
  it("chunks and reassembles uncompressed multi-byte UTF-8 text and binary payloads with exact wire headers", async () => {
    const delivered: (string | Uint8Array)[] = [];
    const wireFrames: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    const sender = new FrameTransport({
      frameBytes: 64,
      send: (frame) => {
        wireFrames.push(frame);
        receiver.receive(frame);
      },
      deliver: () => {},
    });
    sender.enabled = receiver.enabled = true;

    // Multi-byte UTF-8 (emoji + CJK + ASCII) split across 60-byte chunk boundaries
    const text = "🌍日本語-chunk-boundary-test-🚀-".repeat(25);
    await sender.send(text);

    expect(wireFrames.length).toBeGreaterThan(4);
    for (let i = 0; i < wireFrames.length; i++) {
      const wire = wireFrames[i] as Uint8Array;
      expect(wire[0]).toBe(0x31);
      expect(wire[1]).toBe(1);
      expect(wire[2]).toBe(0); // text
      const expectedFlags = (i === 0 ? 0x01 : 0) | (i === wireFrames.length - 1 ? 0x02 : 0);
      expect(wire[3]).toBe(expectedFlags);
      expect(wire.byteLength).toBeLessThanOrEqual(64);
    }
    expect(delivered).toEqual([text]);

    // Multi-chunk uncompressed binary payload (> 4 chunks) returns detached owned buffer
    const binaryWire: Uint8Array[] = [];
    const binaryDelivered: Uint8Array[] = [];
    const binReceiver = new FrameTransport({
      frameBytes: 1024,
      send: () => {},
      deliver: (frame) => binaryDelivered.push(frame as Uint8Array),
    });
    const binSender = new FrameTransport({
      frameBytes: 1024,
      send: (frame) => {
        binaryWire.push(frame as Uint8Array);
        binReceiver.receive(frame);
      },
      deliver: () => {},
    });
    binSender.enabled = binReceiver.enabled = true;

    const binary = new Uint8Array(4096);
    for (let i = 0; i < binary.length; i++) binary[i] = (i * 31) & 0xff;
    await binSender.send(binary);

    expect(binaryWire.length).toBe(5);
    expect(binaryDelivered).toHaveLength(1);
    expect(binaryDelivered[0]).toEqual(binary);
    // Mutating delivered buffer must not affect wire chunk buffers
    binaryDelivered[0]![0] ^= 0xff;
    expect(binaryWire[0]![4]).toBe(binary[0]);
  });

  it("handles single-chunk uncompressed envelopes for both text and binary with detached binary output", () => {
    const delivered: (string | Uint8Array)[] = [];
    const receiver = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    receiver.enabled = true;

    const textPayload = new TextEncoder().encode("single-chunk-utf8-✓");
    const textWire = new Uint8Array(4 + textPayload.byteLength);
    textWire.set([0x31, 1, 0, 0x03]); // START | END
    textWire.set(textPayload, 4);
    receiver.receive(textWire);

    const binWire = new Uint8Array([0x31, 1, 1, 0x03, 10, 20, 30, 40]);
    receiver.receive(binWire);

    expect(delivered[0]).toBe("single-chunk-utf8-✓");
    expect(delivered[1]).toEqual(new Uint8Array([10, 20, 30, 40]));
    // Mutating wire buffer after delivery must not mutate delivered binary frame
    binWire[4] = 99;
    expect((delivered[1] as Uint8Array)[0]).toBe(10);
  });

  it("keeps reused fatal TextDecoder stateless after invalid UTF-8 errors", () => {
    const codec = createNodeDeflateRawCodec();
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0x80, 0x81]);
    const invalidWire = new Uint8Array(4 + invalidUtf8.byteLength);
    invalidWire.set([0x31, 1, 0, 0x03]);
    invalidWire.set(invalidUtf8, 4);

    const badReceiver = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: () => {
        throw new Error("Should not deliver invalid UTF-8");
      },
    });
    badReceiver.enabled = true;
    expect(() => badReceiver.receive(invalidWire)).toThrow(FrameTransportProtocolError);

    // Also test fatal UTF-8 error on compressed decode path
    const deflatedBad = deflateRawSync(invalidUtf8);
    const badEncodedWire = new Uint8Array(4 + deflatedBad.byteLength);
    badEncodedWire.set([0x31, 1, 0, 0x07]);
    badEncodedWire.set(deflatedBad, 4);

    const badEncodedReceiver = new FrameTransport({
      frameBytes: 64,
      send: () => {},
      deliver: () => {
        throw new Error("Should not deliver invalid UTF-8");
      },
    });
    badEncodedReceiver.enabled = true;
    badEncodedReceiver.codec = codec;
    expect(() => badEncodedReceiver.receive(badEncodedWire)).toThrow(FrameTransportProtocolError);

    // Subsequent valid UTF-8 decode on a fresh transport must succeed cleanly
    const delivered: (string | Uint8Array)[] = [];
    const goodReceiver = new FrameTransport({
      frameBytes: 64 * 1024,
      send: () => {},
      deliver: (frame) => delivered.push(frame),
    });
    goodReceiver.enabled = true;
    goodReceiver.codec = codec;
    goodReceiver.receive(encodedTextFrame("valid-utf8-after-error-🌍"));
    expect(delivered).toEqual(["valid-utf8-after-error-🌍"]);
  });

  it("inspects host-routed frame headers accurately across valid, edge, and malformed routes", async () => {
    const base = createNodeDeflateRawCodec();
    const encodedInputs: Uint8Array[] = [];
    const spyCodec: FrameCodec = {
      id: base.id,
      encode(input) {
        encodedInputs.push(input);
        return base.encode(input);
      },
      decode: (input, max) => base.decode(input, max),
    };
    const wireFrames: (string | Uint8Array)[] = [];
    const sender = new FrameTransport({
      frameBytes: 64 * 1024,
      minCompressBytes: 16,
      send: (frame) => {
        wireFrames.push(frame);
      },
      deliver: () => {},
    });
    sender.enabled = true;
    sender.codec = spyCodec;

    const payloadText = "compressible-routed-payload-".repeat(80);
    const innerEncoded = encodedTextFrame(payloadText);

    // 1. Max-length (256-byte) routeId carrying an encoded frame -> skip re-compression
    const maxRouteId = "r".repeat(256);
    const maxRouteEncoded = encodeHostRouteFrame(maxRouteId, innerEncoded);
    await sender.send(maxRouteEncoded);
    expect(encodedInputs).toHaveLength(0);
    expect(wireFrames[0]).toEqual(maxRouteEncoded);

    // 2. Multi-byte UTF-8 routeId carrying an encoded frame -> skip re-compression
    const utf8RouteEncoded = encodeHostRouteFrame("host-🌍-route", innerEncoded);
    await sender.send(utf8RouteEncoded);
    expect(encodedInputs).toHaveLength(0);
    expect(wireFrames[1]).toEqual(utf8RouteEncoded);

    // 3. Routed frame carrying an UNENCODED 0x31 chunk (missing FLAG_ENCODED) -> MUST compress
    const innerUnencoded = new Uint8Array(4 + 128);
    innerUnencoded.set([0x31, 1, 0, 0x03]); // START | END without ENCODED
    innerUnencoded.fill(0x61, 4);
    const routedUnencoded = encodeHostRouteFrame("route-raw-chunk", innerUnencoded);
    await sender.send(routedUnencoded);
    expect(encodedInputs).toHaveLength(1);
    expect((wireFrames[2] as Uint8Array)[0]).toBe(0x31);

    // 4. Routed frame carrying wrong version (0x31, version=2, encoded) -> MUST compress
    const innerWrongVersion = new Uint8Array(4 + 128);
    innerWrongVersion.set([0x31, 2, 0, 0x07]);
    innerWrongVersion.fill(0x62, 4);
    const routedWrongVersion = encodeHostRouteFrame("route-v2", innerWrongVersion);
    await sender.send(routedWrongVersion);
    expect(encodedInputs).toHaveLength(2);

    // 5. Malformed host-route headers (routeIdLength=0, routeIdLength=257, truncated) -> MUST compress safely
    const zeroLenRoute = new Uint8Array(64);
    zeroLenRoute[0] = 0x30;
    zeroLenRoute[1] = 0;
    zeroLenRoute[2] = 0;
    zeroLenRoute.fill(0x63, 3);
    await sender.send(zeroLenRoute);
    expect(encodedInputs).toHaveLength(3);

    const overMaxLenRoute = new Uint8Array(300);
    overMaxLenRoute[0] = 0x30;
    overMaxLenRoute[1] = 1; // 257 > 256
    overMaxLenRoute[2] = 1;
    overMaxLenRoute.fill(0x64, 3);
    await sender.send(overMaxLenRoute);
    expect(encodedInputs).toHaveLength(4);
  });

  it("rejects malformed chunk headers, sequences, kind changes, interruptions, and oversized messages", async () => {
    const makeReceiver = (maxMessageBytes = 1024) => {
      let activityCount = 0;
      const receiver = new FrameTransport({
        frameBytes: 64,
        maxMessageBytes,
        send: () => {},
        deliver: () => {
          throw new Error("Unexpected delivery");
        },
        onActivity: () => {
          activityCount++;
        },
      });
      receiver.enabled = true;
      return { receiver, getActivity: () => activityCount };
    };

    // Too short (<= 4 bytes)
    expect(() => makeReceiver().receiver.receive(new Uint8Array([0x31, 1, 0, 0x03]))).toThrow(
      FrameTransportProtocolError,
    );
    // Wrong version
    expect(() => makeReceiver().receiver.receive(new Uint8Array([0x31, 2, 0, 0x03, 65]))).toThrow(
      FrameTransportProtocolError,
    );
    // Invalid kind (> 1)
    expect(() => makeReceiver().receiver.receive(new Uint8Array([0x31, 1, 2, 0x03, 65]))).toThrow(
      FrameTransportProtocolError,
    );
    // Unknown flag bit
    expect(() => makeReceiver().receiver.receive(new Uint8Array([0x31, 1, 0, 0x0b, 65]))).toThrow(
      FrameTransportProtocolError,
    );
    // Continuation without START
    expect(() => makeReceiver().receiver.receive(new Uint8Array([0x31, 1, 0, 0x02, 65]))).toThrow(
      FrameTransportProtocolError,
    );

    // Duplicate START mid-assembly
    {
      const { receiver } = makeReceiver();
      receiver.receive(new Uint8Array([0x31, 1, 0, 0x01, 65]));
      expect(() => receiver.receive(new Uint8Array([0x31, 1, 0, 0x01, 66]))).toThrow(
        FrameTransportProtocolError,
      );
    }

    // Chunk kind changed mid-assembly
    {
      const { receiver } = makeReceiver();
      receiver.receive(new Uint8Array([0x31, 1, 0, 0x01, 65]));
      expect(() => receiver.receive(new Uint8Array([0x31, 1, 1, 0x02, 66]))).toThrow(
        FrameTransportProtocolError,
      );
    }

    // Interrupted chunked message by raw text or non-0x31 binary does not invoke onActivity
    {
      const { receiver, getActivity } = makeReceiver();
      receiver.receive(new Uint8Array([0x31, 1, 0, 0x01, 65]));
      expect(getActivity()).toBe(1);
      expect(() => receiver.receive("interrupting-text")).toThrow(FrameTransportProtocolError);
      expect(getActivity()).toBe(1);
    }

    // Oversized multi-chunk assembly exceeding maxMessageBytes
    {
      const { receiver } = makeReceiver(10);
      receiver.receive(new Uint8Array([0x31, 1, 1, 0x01, 1, 2, 3, 4, 5, 6]));
      expect(() => receiver.receive(new Uint8Array([0x31, 1, 1, 0x02, 7, 8, 9, 10, 11]))).toThrow(
        FrameTransportProtocolError,
      );
    }

    // Outbound send rejects oversized multi-byte UTF-8 string based on UTF-8 byte length
    {
      const sender = new FrameTransport({
        frameBytes: 64,
        maxMessageBytes: 10,
        send: () => {},
        deliver: () => {},
      });
      // 3 emojis = 6 UTF-16 code units, but 12 UTF-8 bytes (> 10)
      expect(() => sender.send("🌍🌍🌍")).toThrow("Logical message too large");
    }

    // Inbound decode queue byte limit enforced for queued multi-byte text behind async decode
    {
      const delayed = createDelayedCodec(createNodeDeflateRawCodec(), 0, 20);
      const receiver = new FrameTransport({
        frameBytes: 64 * 1024,
        maxMessageBytes: 256,
        send: () => {},
        deliver: () => {},
      });
      receiver.enabled = true;
      receiver.codec = delayed;

      const wire = encodedTextFrame("queued-async-".repeat(15));
      expect(wire.byteLength).toBeLessThan(256);
      receiver.receive(wire);
      // 80 emojis = 320 UTF-8 bytes (> 256) queued behind in-flight async decode -> must reject
      expect(() => receiver.receive("🌍".repeat(80))).toThrow(FrameTransportProtocolError);
      await receiver.flushInbound();
    }
  });
});
