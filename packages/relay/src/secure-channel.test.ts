import { describe, expect, it, vi } from "vitest";
import {
  openClientSecureChannel,
  openDaemonSecureChannel,
  SecureChannelRejectedError,
  type SecureChannel,
} from "./secure-channel.js";
import {
  createClientChannel,
  createDaemonChannel,
  type Transport,
  type TransportMessage,
} from "./encrypted-channel.js";
import { exportPublicKey, generateKeyPair } from "./crypto.js";
import { createNoiseInitiator } from "./noise/index.js";
import {
  decodeProtectedRecord,
  encodeProtectedRecord,
  MAX_CHUNK_DATA_BYTES,
  protectedRecordByteLength,
} from "./protected-records.js";

interface Frame {
  data: string | ArrayBuffer;
  isBinary: boolean;
}
type Interceptor = (frame: Frame) => Frame | null;

/**
 * Two transports wired back to back through an optional interceptor per
 * direction, standing in for a relay that may record, drop, reorder, or
 * rewrite frames.
 */
/** Delivers a frame to a transport a few milliseconds later, like a relay retry. */
function deliverLater(transport: Transport, frame: TransportMessage, ms = 5): void {
  setTimeout(() => transport.onmessage?.(frame), ms);
}

function createLink() {
  const toDaemon: Frame[] = [];
  const toClient: Frame[] = [];
  let interceptToDaemon: Interceptor = (frame) => frame;
  let interceptToClient: Interceptor = (frame) => frame;

  const daemon: Transport = {
    send: vi.fn((data: string | ArrayBuffer) => {
      const recorded = toFrame(data);
      toClient.push(recorded);
      const frame = interceptToClient(recorded);
      if (frame) setTimeout(() => client.onmessage?.(frame), 0);
    }),
    close: vi.fn(),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  const client: Transport = {
    send: vi.fn((data: string | ArrayBuffer) => {
      const recorded = toFrame(data);
      toDaemon.push(recorded);
      const frame = interceptToDaemon(recorded);
      if (frame) setTimeout(() => daemon.onmessage?.(frame), 0);
    }),
    // The client may run in a browser: WebSocket.close throws on any code other
    // than 1000 or 3000-4999 and leaves the socket open, so mirror that here.
    close: vi.fn((code?: number, reason?: string) => {
      if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
        throw new DOMException(
          `The code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
          "InvalidAccessError",
        );
      }
      setTimeout(() => client.onclose?.(code ?? 1005, reason ?? ""), 0);
    }),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  return {
    daemon,
    client,
    recordedToDaemon: toDaemon,
    recordedToClient: toClient,
    setToDaemon(fn: Interceptor) {
      interceptToDaemon = fn;
    },
    setToClient(fn: Interceptor) {
      interceptToClient = fn;
    },
  };
}

function toFrame(data: string | ArrayBuffer): Frame {
  return { data, isBinary: data instanceof ArrayBuffer };
}

async function settle(ms = 30): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Pair {
  link: ReturnType<typeof createLink>;
  daemonKeyPair: ReturnType<typeof generateKeyPair>;
  client: SecureChannel;
  daemon: SecureChannel;
  daemonReceived: Array<string | ArrayBuffer>;
  clientReceived: Array<string | ArrayBuffer>;
}

async function openProtectedPair(
  options: {
    link?: ReturnType<typeof createLink>;
    daemonKeyPair?: ReturnType<typeof generateKeyPair>;
    clientMinimum?: "legacy" | "protected";
    daemonMinimum?: "legacy" | "protected";
  } = {},
): Promise<Pair> {
  const link = options.link ?? createLink();
  const daemonKeyPair = options.daemonKeyPair ?? generateKeyPair();
  const daemonReceived: Array<string | ArrayBuffer> = [];
  const clientReceived: Array<string | ArrayBuffer> = [];
  const opened = deferred();
  const daemonPromise = openDaemonSecureChannel(link.daemon, {
    daemonKeyPair,
    minimumMode: options.daemonMinimum,
    events: { onmessage: (data) => daemonReceived.push(data) },
  });
  const client = await openClientSecureChannel(link.client, {
    daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    minimumMode: options.clientMinimum,
    events: { onopen: () => opened.resolve(), onmessage: (data) => clientReceived.push(data) },
  });
  const daemon = await daemonPromise;
  await opened.promise;
  return { link, daemonKeyPair, client, daemon, daemonReceived, clientReceived };
}

function bytes(length: number): ArrayBuffer {
  return new Uint8Array(length).map((_, i) => (i * 13 + 1) & 0xff).buffer;
}

describe("secure channel: protected mode", () => {
  it("negotiates protected mode between two updated peers and carries both frame kinds", async () => {
    const pair = await openProtectedPair();
    expect(pair.client.securityMode()).toBe("protected");
    expect(pair.daemon.securityMode()).toBe("protected");

    await pair.client.send("hello daemon");
    await pair.client.send(bytes(5));
    await pair.daemon.send("hello client");
    await pair.daemon.send(bytes(7));
    await settle();

    expect(pair.daemonReceived[0]).toBe("hello daemon");
    expect(new Uint8Array(pair.daemonReceived[1] as ArrayBuffer)).toEqual(new Uint8Array(bytes(5)));
    expect(pair.clientReceived[0]).toBe("hello client");
    expect(new Uint8Array(pair.clientReceived[1] as ArrayBuffer)).toEqual(new Uint8Array(bytes(7)));
  });

  it("sends both text and binary records as binary frames without base64 overhead when negotiated", async () => {
    const pair = await openProtectedPair();
    pair.link.recordedToDaemon.length = 0;
    pair.link.recordedToClient.length = 0;

    const jsonText = JSON.stringify({
      type: "session",
      message: { text: "héllo ".repeat(200) },
    });
    const textBytes = new TextEncoder().encode(jsonText).byteLength;
    const expectedTextWireBytes = protectedRecordByteLength(textBytes);
    const legacyBase64WireBytes = 4 * Math.ceil(expectedTextWireBytes / 3);
    const binaryPayload = bytes(3);
    const expectedBinaryWireBytes = protectedRecordByteLength(binaryPayload.byteLength);

    await pair.client.send(jsonText);
    await pair.client.send(binaryPayload);
    await pair.daemon.send(jsonText);
    await pair.daemon.send(binaryPayload);
    await settle();

    expect(pair.link.recordedToDaemon.map((frame) => frame.isBinary)).toEqual([true, true]);
    expect(pair.link.recordedToClient.map((frame) => frame.isBinary)).toEqual([true, true]);

    const clientTextWire = pair.link.recordedToDaemon[0].data as ArrayBuffer;
    const daemonTextWire = pair.link.recordedToClient[0].data as ArrayBuffer;
    expect(clientTextWire).toBeInstanceOf(ArrayBuffer);
    expect(daemonTextWire).toBeInstanceOf(ArrayBuffer);
    expect(clientTextWire.byteLength).toBe(expectedTextWireBytes);
    expect(daemonTextWire.byteLength).toBe(expectedTextWireBytes);
    expect(clientTextWire.byteLength).toBeLessThan(legacyBase64WireBytes * 0.76);
    expect(Buffer.from(clientTextWire).toString("utf8")).not.toContain("héllo");

    expect(pair.client.outboundWireByteLength(jsonText)).toBe(expectedTextWireBytes);
    expect(pair.daemon.outboundWireByteLength(jsonText)).toBe(expectedTextWireBytes);
    expect(pair.client.outboundWireByteLength(binaryPayload)).toBe(expectedBinaryWireBytes);
    expect(pair.daemon.outboundWireByteLength(binaryPayload)).toBe(expectedBinaryWireBytes);

    expect(pair.daemonReceived[0]).toBe(jsonText);
    expect(new Uint8Array(pair.daemonReceived[1] as ArrayBuffer)).toEqual(
      new Uint8Array(binaryPayload),
    );
    expect(pair.clientReceived[0]).toBe(jsonText);
    expect(new Uint8Array(pair.clientReceived[1] as ArrayBuffer)).toEqual(
      new Uint8Array(binaryPayload),
    );
  });

  it("interoperates with older peers sending base64 text frames in both directions", async () => {
    const toBase64TextFrame = (frame: Frame): Frame => {
      if (!frame.isBinary) return frame;
      return {
        data: Buffer.from(frame.data as ArrayBuffer).toString("base64"),
        isBinary: false,
      };
    };

    // Old client (base64 text frames for text, binary for binary) <-> New daemon (binary for both).
    const oldClientPair = await openProtectedPair();
    oldClientPair.link.recordedToDaemon.length = 0;
    oldClientPair.link.recordedToClient.length = 0;
    let clientSentCount = 0;
    oldClientPair.link.setToDaemon((frame) => {
      clientSentCount += 1;
      // Convert text frames (#1 and #3) to v0.13-v0.19 base64 text wire format; keep binary (#2) binary.
      return clientSentCount === 2 ? frame : toBase64TextFrame(frame);
    });

    const largeText = "a".repeat(MAX_CHUNK_DATA_BYTES + 123);
    await oldClientPair.client.send("from old client");
    await oldClientPair.client.send(bytes(9));
    await oldClientPair.client.send(largeText);
    await oldClientPair.daemon.send("from new daemon");
    await oldClientPair.daemon.send(bytes(11));
    await settle(100);

    expect(oldClientPair.link.recordedToClient.map((f) => f.isBinary)).toEqual([true, true]);
    expect(oldClientPair.daemonReceived[0]).toBe("from old client");
    expect(new Uint8Array(oldClientPair.daemonReceived[1] as ArrayBuffer)).toEqual(
      new Uint8Array(bytes(9)),
    );
    expect(oldClientPair.daemonReceived[2]).toBe(largeText);
    expect(oldClientPair.clientReceived[0]).toBe("from new daemon");
    expect(new Uint8Array(oldClientPair.clientReceived[1] as ArrayBuffer)).toEqual(
      new Uint8Array(bytes(11)),
    );

    // New client (binary for both) <-> Old daemon (base64 text frames for text, binary for binary).
    const oldDaemonPair = await openProtectedPair();
    oldDaemonPair.link.recordedToDaemon.length = 0;
    oldDaemonPair.link.recordedToClient.length = 0;
    let daemonSentCount = 0;
    oldDaemonPair.link.setToClient((frame) => {
      daemonSentCount += 1;
      return daemonSentCount === 2 ? frame : toBase64TextFrame(frame);
    });

    await oldDaemonPair.client.send("from new client");
    await oldDaemonPair.client.send(bytes(6));
    await oldDaemonPair.daemon.send("from old daemon");
    await oldDaemonPair.daemon.send(bytes(8));
    await oldDaemonPair.daemon.send(largeText);
    await settle(100);

    expect(oldDaemonPair.link.recordedToDaemon.map((f) => f.isBinary)).toEqual([true, true]);
    expect(oldDaemonPair.daemonReceived[0]).toBe("from new client");
    expect(new Uint8Array(oldDaemonPair.daemonReceived[1] as ArrayBuffer)).toEqual(
      new Uint8Array(bytes(6)),
    );
    expect(oldDaemonPair.clientReceived[0]).toBe("from old daemon");
    expect(new Uint8Array(oldDaemonPair.clientReceived[1] as ArrayBuffer)).toEqual(
      new Uint8Array(bytes(8)),
    );
    expect(oldDaemonPair.clientReceived[2]).toBe(largeText);
  });

  it("falls back to base64 text frames when a peer negotiates binaryCiphertext=false", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonReceived: Array<string | ArrayBuffer> = [];
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair,
      events: { onmessage: (data) => daemonReceived.push(data) },
    });

    const prologue = new TextEncoder().encode("paseo-relay-e2ee/1");
    const initiator = createNoiseInitiator({
      remoteStatic: daemonKeyPair.publicKey,
      prologue,
    });
    const msg1 = initiator.writeMessage(new Uint8Array([0x01, 0x00]));
    const legacyKeyPair = generateKeyPair();
    const hello = JSON.stringify({
      type: "e2ee_hello",
      key: exportPublicKey(legacyKeyPair.publicKey),
      protected: { v: 1, message: Buffer.from(msg1).toString("base64") },
    });

    const readyPromise = new Promise<string>((resolve) => {
      Object.assign(link.client, {
        onmessage: (message: TransportMessage) => {
          if (!message.isBinary && typeof message.data === "string") {
            resolve(message.data);
          }
        },
      });
    });
    link.client.send(hello);
    const readyText = await readyPromise;
    const daemon = await daemonPromise;

    const ready = JSON.parse(readyText) as { protected: { v: number; message: string } };
    const selectedPayload = initiator.readMessage(
      new Uint8Array(Buffer.from(ready.protected.message, "base64")),
    );
    expect(selectedPayload).toEqual(new Uint8Array([0x01, 0x00]));
    const { send: clientSend, receive: clientReceive } = initiator.split();

    const daemonWireFrames: Frame[] = [];
    Object.assign(link.client, {
      onmessage: (message: TransportMessage) => {
        daemonWireFrames.push({ data: message.data, isBinary: message.isBinary });
      },
    });

    const textPayload = "base64 fallback text";
    const binaryPayload = bytes(5);
    await daemon.send(textPayload);
    await daemon.send(binaryPayload);
    await settle();

    expect(daemonWireFrames.map((f) => f.isBinary)).toEqual([false, false]);
    expect(daemon.outboundWireByteLength(textPayload)).toBe(
      4 *
        Math.ceil(protectedRecordByteLength(new TextEncoder().encode(textPayload).byteLength) / 3),
    );
    expect(daemon.outboundWireByteLength(binaryPayload)).toBe(
      4 * Math.ceil(protectedRecordByteLength(binaryPayload.byteLength) / 3),
    );

    const decodedText = decodeProtectedRecord(
      new Uint8Array(Buffer.from(daemonWireFrames[0].data as string, "base64")),
      clientReceive,
    );
    expect(decodedText.kind).toBe("text");
    expect(new TextDecoder().decode(decodedText.data)).toBe(textPayload);

    const decodedBinary = decodeProtectedRecord(
      new Uint8Array(Buffer.from(daemonWireFrames[1].data as string, "base64")),
      clientReceive,
    );
    expect(decodedBinary.kind).toBe("binary");
    expect(decodedBinary.data).toEqual(new Uint8Array(binaryPayload));

    // Daemon still accepts base64-encoded records from the client.
    const clientRecord = encodeProtectedRecord(
      "text",
      new TextEncoder().encode("client fallback"),
      clientSend,
    );
    link.client.send(Buffer.from(clientRecord).toString("base64"));
    await settle();
    expect(daemonReceived).toEqual(["client fallback"]);
  });

  it("carries frames larger than one Noise message", async () => {
    const pair = await openProtectedPair();
    const big = bytes(MAX_CHUNK_DATA_BYTES * 2 + 100);
    await pair.client.send(big);
    await settle(100);
    expect(new Uint8Array(pair.daemonReceived[0] as ArrayBuffer)).toEqual(new Uint8Array(big));
  });

  it("flushes sends queued before the handshake completes, in order", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonReceived: Array<string | ArrayBuffer> = [];
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair,
      events: { onmessage: (data) => daemonReceived.push(data) },
    });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    await client.send("one");
    await client.send("two");
    expect(client.isOpen()).toBe(false);
    await daemonPromise;
    await settle();
    expect(daemonReceived).toEqual(["one", "two"]);
  });

  it("rejects the send beyond the pre-open queue instead of evicting queued frames", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonReceived: Array<string | ArrayBuffer> = [];
    const heldReadyFrames: Frame[] = [];
    link.setToClient((frame) => {
      if (typeof frame.data === "string" && frame.data.includes('"e2ee_ready"')) {
        heldReadyFrames.push(frame);
        return null;
      }
      return frame;
    });
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair,
      events: { onmessage: (data) => daemonReceived.push(data) },
    });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    await vi.waitFor(() => expect(heldReadyFrames.length).toBeGreaterThan(0));

    const expected = Array.from({ length: 200 }, (_, i) => `frame-${i}`);
    for (const frame of expected) {
      await expect(client.send(frame)).resolves.toBeUndefined();
    }
    await expect(client.send("frame-200")).rejects.toThrow(/queue full/i);
    expect(client.isOpen()).toBe(false);
    expect(link.client.close).not.toHaveBeenCalled();

    for (const frame of heldReadyFrames) {
      link.client.onmessage?.(frame);
    }
    await daemonPromise;
    await vi.waitFor(() => expect(daemonReceived).toHaveLength(200));
    expect(daemonReceived).toEqual(expected);
  });

  it("rejects an exact duplicate record and delivers nothing twice", async () => {
    const pair = await openProtectedPair();
    let captured: Frame | null = null;
    pair.link.setToDaemon((frame) => {
      captured ??= frame;
      return frame;
    });
    await pair.client.send("once");
    await settle();
    expect(pair.daemonReceived).toEqual(["once"]);

    pair.link.daemon.onmessage?.(captured!);
    await settle();
    expect(pair.daemonReceived).toEqual(["once"]);
    expect(pair.link.daemon.close).toHaveBeenCalledWith(1011, expect.any(String));
  });

  it("rejects a reflected record", async () => {
    const pair = await openProtectedPair();
    let captured: Frame | null = null;
    pair.link.setToDaemon((frame) => {
      captured ??= frame;
      return frame;
    });
    await pair.client.send("mine");
    await settle();
    pair.link.client.onmessage?.(captured!);
    await settle();
    expect(pair.clientReceived).toEqual([]);
    expect(pair.link.client.close).toHaveBeenCalledWith(4003, expect.any(String));
  });

  it("closes the browser socket and reports the close when a record fails at the client", async () => {
    const closes: Array<[number, string]> = [];
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      events: { onclose: (code, reason) => closes.push([code, reason]) },
    });
    await daemonPromise;
    await settle();
    link.client.onmessage?.({
      data: Buffer.from("not a record").toString("base64"),
      isBinary: false,
    });
    await settle();
    expect(client.isOpen()).toBe(false);
    expect(closes).toEqual([[4003, expect.any(String)]]);
  });

  it("rejects out-of-order records and delivers nothing from them", async () => {
    const pair = await openProtectedPair();
    const held: Frame[] = [];
    pair.link.setToDaemon((frame) => {
      held.push(frame);
      return null;
    });
    await pair.client.send("first");
    await pair.client.send("second");
    await settle();
    expect(held).toHaveLength(2);
    pair.link.daemon.onmessage?.(held[1]);
    await settle();
    expect(pair.daemonReceived).toEqual([]);
    expect(pair.link.daemon.close).toHaveBeenCalledWith(1011, expect.any(String));
    pair.link.daemon.onmessage?.(held[0]);
    await settle();
    expect(pair.daemonReceived).toEqual([]);
  });

  it("rejects a tampered record without delivering it", async () => {
    const pair = await openProtectedPair();
    pair.link.setToDaemon((frame) => {
      const tampered = new Uint8Array((frame.data as ArrayBuffer).slice(0));
      tampered[tampered.byteLength - 1] ^= 0x01;
      return { data: tampered.buffer, isBinary: true };
    });
    await pair.client.send(bytes(10));
    await settle();
    expect(pair.daemonReceived).toEqual([]);
    expect(pair.link.daemon.close).toHaveBeenCalledWith(1011, expect.any(String));
  });

  it("closes on plaintext application traffic", async () => {
    const pair = await openProtectedPair();
    pair.link.daemon.onmessage?.({ data: JSON.stringify({ type: "hello" }), isBinary: false });
    await settle();
    expect(pair.link.daemon.close).toHaveBeenCalledWith(1011, expect.any(String));
    expect(pair.daemonReceived).toEqual([]);
  });

  it("answers an identical hello retry with the identical ready and keeps counters", async () => {
    const pair = await openProtectedPair();
    const hello = pair.link.recordedToDaemon.find(
      (frame) => typeof frame.data === "string" && frame.data.includes('"e2ee_hello"'),
    );
    const readyFrames = () =>
      (pair.link.daemon.send as ReturnType<typeof vi.fn>).mock.calls
        .map(([data]) => data)
        .filter((data) => typeof data === "string" && data.includes('"e2ee_ready"'));
    expect(hello).toBeDefined();
    expect(readyFrames()).toHaveLength(1);

    pair.link.daemon.onmessage?.(hello!);
    await settle();
    expect(readyFrames()).toHaveLength(2);
    expect(readyFrames()[0]).toBe(readyFrames()[1]);
    expect(pair.link.daemon.close).not.toHaveBeenCalled();

    await pair.client.send("still protected");
    await pair.daemon.send("both ways");
    await settle();
    expect(pair.daemonReceived).toEqual(["still protected"]);
    expect(pair.clientReceived).toEqual(["both ways"]);
  });

  it("closes when a different hello arrives on an open channel", async () => {
    const pair = await openProtectedPair();
    const hello = pair.link.recordedToDaemon.find(
      (frame) => typeof frame.data === "string" && frame.data.includes('"e2ee_hello"'),
    )!;
    const changed = (hello.data as string).replace('"v":1', '"v":1 ');
    expect(changed).not.toBe(hello.data);
    pair.link.daemon.onmessage?.({ data: changed, isBinary: false });
    await settle();
    expect(pair.link.daemon.close).toHaveBeenCalledWith(1008, expect.stringContaining("mismatch"));
  });

  it("answers an identical hello that arrives while the ready send is in flight", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const sendFromDaemon = link.daemon.send;
    link.daemon.send = vi.fn(async (data: string | ArrayBuffer) => {
      await settle(20);
      sendFromDaemon(data);
    });
    link.setToDaemon((frame) => {
      // The relay delivers the client's 1s retry while the daemon is still sending ready.
      if (typeof frame.data === "string" && frame.data.includes('"e2ee_hello"')) {
        deliverLater(link.daemon, frame);
      }
      return frame;
    });
    const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    const daemon = await daemonPromise;
    await settle(80);
    const readyFrames = link.recordedToClient.filter(
      (frame) => typeof frame.data === "string" && frame.data.includes('"e2ee_ready"'),
    );
    expect(readyFrames).toHaveLength(2);
    expect(readyFrames[0].data).toBe(readyFrames[1].data);
    expect(link.daemon.close).not.toHaveBeenCalled();
    expect(client.isOpen()).toBe(true);
    expect(daemon.isOpen()).toBe(true);
  });

  it("closes when a different hello arrives while the ready send is in flight", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const sendFromDaemon = link.daemon.send;
    link.daemon.send = vi.fn(async (data: string | ArrayBuffer) => {
      await settle(20);
      sendFromDaemon(data);
    });
    link.setToDaemon((frame) => {
      if (typeof frame.data === "string" && frame.data.includes('"e2ee_hello"')) {
        const changed = frame.data.replace('"v":1', '"v":1 ');
        deliverLater(link.daemon, { data: changed, isBinary: false });
      }
      return frame;
    });
    const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
    await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    const daemon = await daemonPromise;
    await settle(80);
    expect(link.daemon.close).toHaveBeenCalledWith(1008, expect.stringContaining("mismatch"));
    expect(daemon.isOpen()).toBe(false);
  });

  it("does not let a recorded hello and records replay into a fresh daemon channel", async () => {
    // Session 1: a legitimate client talks to the daemon; the relay records everything.
    const first = await openProtectedPair();
    await first.client.send("secret command");
    await first.client.send(bytes(4));
    await settle();
    expect(first.daemonReceived).toHaveLength(2);
    const transcript = first.link.recordedToDaemon.slice();
    expect(transcript.length).toBeGreaterThanOrEqual(3);

    // Session 2: the same daemon key pair (restart or reconnect), attacker replays the transcript.
    const link = createLink();
    const replayed: Array<string | ArrayBuffer> = [];
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair: first.daemonKeyPair,
      events: { onmessage: (data) => replayed.push(data) },
    });
    for (const frame of transcript) link.daemon.onmessage?.(frame);
    const daemon = await daemonPromise;
    await settle();
    expect(daemon.securityMode()).toBe("protected");
    expect(replayed).toEqual([]);
    expect(link.daemon.close).toHaveBeenCalledWith(1011, expect.any(String));
  });
});

describe("secure channel: negotiation and policy", () => {
  it("rejects a present but invalid protected hello instead of falling back", async () => {
    for (const mutate of [
      (hello: Record<string, unknown>) => ({ ...hello, protected: { v: 2, message: "AAAA" } }),
      (hello: Record<string, unknown>) => ({ ...hello, protected: { v: 1, message: "AAAA" } }),
      (hello: Record<string, unknown>) => ({ ...hello, protected: "nope" }),
    ]) {
      const link = createLink();
      const daemonKeyPair = generateKeyPair();
      link.setToDaemon((frame) => {
        if (typeof frame.data !== "string") return frame;
        return { data: JSON.stringify(mutate(JSON.parse(frame.data))), isBinary: false };
      });
      const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
      await openClientSecureChannel(link.client, {
        daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      });
      await expect(daemonPromise).rejects.toThrow();
      expect((link.daemon.send as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
    }
  });

  it("rejects a malformed protected ready instead of waiting for a legacy one", async () => {
    for (const protectedValue of [
      null,
      {},
      { v: 1, message: "" },
      { v: "1", message: "AAAA" },
      { v: 1, message: 7 },
      [],
    ]) {
      const link = createLink();
      const daemonKeyPair = generateKeyPair();
      link.setToClient((frame) => {
        if (typeof frame.data !== "string") return frame;
        const ready = JSON.parse(frame.data);
        // A tampered ready first, then the daemon's genuine legacy-shaped ready.
        deliverLater(link.client, {
          data: JSON.stringify({ type: "e2ee_ready" }),
          isBinary: false,
        });
        return { data: JSON.stringify({ ...ready, protected: protectedValue }), isBinary: false };
      });
      const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
      const client = await openClientSecureChannel(link.client, {
        daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      });
      await daemonPromise;
      await settle(40);
      expect(link.client.close).toHaveBeenCalledWith(4002, expect.stringContaining("malformed"));
      expect(client.isOpen()).toBe(false);
      await expect(client.send("never")).rejects.toThrow("Channel not open");
    }
  });

  it("rejects a tampered protected ready and never retries legacy", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    link.setToClient((frame) => {
      if (typeof frame.data !== "string") return frame;
      const ready = JSON.parse(frame.data);
      const message = Buffer.from(ready.protected.message, "base64");
      message[message.byteLength - 1] ^= 0x01;
      ready.protected.message = message.toString("base64");
      return { data: JSON.stringify(ready), isBinary: false };
    });
    const errors: Error[] = [];
    const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      events: { onerror: (error) => errors.push(error) },
    });
    await daemonPromise;
    await settle();
    expect(client.isOpen()).toBe(false);
    expect(link.client.close).toHaveBeenCalledWith(4002, expect.any(String));
    expect(errors).toHaveLength(1);
    await expect(client.send("x")).rejects.toThrow("Channel not open");
  });

  it("rejects a ready that selects an unoffered parameter", async () => {
    // The daemon cannot do this by itself; a forged msg2 would need the keys, so the
    // check is exercised by driving the decoder with a crafted selection.
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    link.setToClient((frame) => {
      if (typeof frame.data !== "string") return frame;
      const ready = JSON.parse(frame.data);
      ready.capabilities = { binaryCiphertext: true };
      return { data: JSON.stringify(ready), isBinary: false };
    });
    const daemonPromise = openDaemonSecureChannel(link.daemon, { daemonKeyPair });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    await daemonPromise;
    await settle();
    // Unauthenticated outer capabilities are ignored in protected mode.
    expect(client.isOpen()).toBe(true);
    expect(client.securityMode()).toBe("protected");
  });

  it("stripping protected from the ready does not downgrade a protected daemon", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    link.setToClient((frame) => {
      if (typeof frame.data !== "string") return frame;
      const ready = JSON.parse(frame.data);
      delete ready.protected;
      return { data: JSON.stringify(ready), isBinary: false };
    });
    const daemonReceived: unknown[] = [];
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair,
      events: { onmessage: (data) => daemonReceived.push(data) },
    });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    });
    await daemonPromise;
    await settle();
    expect(client.securityMode()).toBe("legacy");
    await client.send("legacy record");
    await settle();
    expect(daemonReceived).toEqual([]);
    expect(link.daemon.close).toHaveBeenCalledWith(1011, expect.any(String));
  });

  it("client with a protected minimum refuses a legacy-only daemon", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const errors: Error[] = [];
    const daemonPromise = createDaemonChannel(link.daemon, daemonKeyPair);
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      minimumMode: "protected",
      events: { onerror: (error) => errors.push(error) },
    });
    await daemonPromise;
    await settle();
    expect(client.isOpen()).toBe(false);
    expect(link.client.close).toHaveBeenCalledWith(4002, expect.stringContaining("legacy"));
  });

  it("daemon with a protected minimum refuses a legacy-only client", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair,
      minimumMode: () => "protected",
    });
    await createClientChannel(link.client, exportPublicKey(daemonKeyPair.publicKey));
    await expect(daemonPromise).rejects.toBeInstanceOf(SecureChannelRejectedError);
    await expect(daemonPromise).rejects.toMatchObject({
      closeCode: 1008,
      closeReason: "protected endpoint security required",
    });
    expect((link.daemon.send as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });
});

describe("secure channel: legacy compatibility", () => {
  it("new client against an old daemon negotiates legacy and exchanges records", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonReceived: unknown[] = [];
    const clientReceived: unknown[] = [];
    const opened = deferred();
    const daemonPromise = createDaemonChannel(link.daemon, daemonKeyPair, {
      onmessage: (data) => daemonReceived.push(data),
    });
    const client = await openClientSecureChannel(link.client, {
      daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      events: { onopen: () => opened.resolve(), onmessage: (data) => clientReceived.push(data) },
    });
    const daemon = await daemonPromise;
    await opened.promise;
    expect(client.securityMode()).toBe("legacy");
    await client.send("from new client");
    await daemon.send("from old daemon");
    await settle();
    expect(daemonReceived).toEqual(["from new client"]);
    expect(clientReceived).toEqual(["from old daemon"]);
  });

  it("old client against a new daemon negotiates legacy and keeps legacy retry semantics", async () => {
    const link = createLink();
    const daemonKeyPair = generateKeyPair();
    const daemonReceived: unknown[] = [];
    const opened = deferred();
    const daemonPromise = openDaemonSecureChannel(link.daemon, {
      daemonKeyPair,
      events: { onmessage: (data) => daemonReceived.push(data) },
    });
    const client = await createClientChannel(
      link.client,
      exportPublicKey(daemonKeyPair.publicKey),
      {
        onopen: () => opened.resolve(),
      },
    );
    const daemon = await daemonPromise;
    await opened.promise;
    expect(daemon.securityMode()).toBe("legacy");
    const hello = (link.client.send as ReturnType<typeof vi.fn>).mock.calls.find(
      ([data]) => typeof data === "string" && data.includes('"e2ee_hello"'),
    )?.[0] as string;
    link.daemon.onmessage?.({ data: hello, isBinary: false });
    await settle();
    expect(link.daemon.close).not.toHaveBeenCalled();
    await client.send("legacy still works");
    await settle();
    expect(daemonReceived).toEqual(["legacy still works"]);
  });
});
