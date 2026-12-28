import type { Socket } from "node:net";
import { deserialize as v8Deserialize, serialize as v8Serialize } from "node:v8";

// Independent test-side wire helpers for compatibility assertions. Kept separate from
// `terminal-worker-frames.ts` so wire-format tests verify the actual byte contract on the socket
// rather than testing the production codec against itself.

export function sendLegacyV8Frame(socket: Socket, value: unknown): void {
  const payload = v8Serialize(value);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  socket.write(Buffer.concat([header, payload]));
}

export function attachLegacyV8Socket(
  socket: Socket,
  onMessage: (message: unknown, firstPayloadByte: number, send: (value: unknown) => void) => void,
): void {
  let buffered = Buffer.alloc(0);
  const send = (value: unknown) => sendLegacyV8Frame(socket, value);
  socket.on("data", (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE(0);
      if (buffered.length < 4 + length) break;
      const payload = buffered.subarray(4, 4 + length);
      buffered = buffered.subarray(4 + length);
      onMessage(v8Deserialize(payload), payload[0]!, send);
    }
  });
}

/** Records the first payload byte (tag) of every complete length-prefixed frame on `socket`. */
export function trackWireFrameTags(socket: Socket, tags: number[]): void {
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE(0);
      if (buffered.length < 4 + length) break;
      if (length > 0) tags.push(buffered[4]!);
      buffered = buffered.subarray(4 + length);
    }
  });
}

/**
 * CommonJS snippet defining `sendFrame(socket, value)` and `decodePayload(payload)` for spawned
 * test worker child scripts speaking either neutral (`>= 10`) or legacy `node:v8` (`<= 9`) wire
 * frames.
 */
export function workerFrameCodecSnippet(protocolVersion: number): string {
  return `
    const v8 = require("node:v8");
    const useNeutral = ${protocolVersion} >= 10;
    function sendFrame(socket, value) {
      const payload = useNeutral
        ? Buffer.concat([Buffer.from([0x01]), Buffer.from(JSON.stringify(value), "utf8")])
        : v8.serialize(value);
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(payload.length, 0);
      socket.write(Buffer.concat([header, payload]));
    }
    function decodePayload(payload) {
      if (!useNeutral) {
        if (payload[0] !== 0xff) throw new Error("expected legacy v8 payload, got 0x" + payload[0].toString(16));
        return v8.deserialize(payload);
      }
      if (payload[0] !== 0x01) throw new Error("expected neutral json payload, got 0x" + payload[0].toString(16));
      return JSON.parse(payload.toString("utf8", 1));
    }
  `;
}
