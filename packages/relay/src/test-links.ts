import { vi } from "vitest";

import type { Transport } from "./encrypted-channel.js";

export interface Frame {
  data: string | ArrayBuffer;
  isBinary: boolean;
}

export type Interceptor = (frame: Frame) => Frame | null;

function toFrame(data: string | ArrayBuffer): Frame {
  return { data, isBinary: data instanceof ArrayBuffer };
}

/**
 * Two transports wired back to back through an optional interceptor per
 * direction, standing in for a relay that may record, drop, reorder, or
 * rewrite frames. Delivery is asynchronous (timer 0), like a real relay hop.
 * `close` on the client mirrors a browser WebSocket: invalid codes throw.
 */
export function createLink() {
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

export type TestLink = ReturnType<typeof createLink>;

/**
 * A {@link createLink} whose delivery can be paused content-blind: while
 * paused, frames in both directions are buffered without inspecting their
 * contents (no handshake token scraping), and `resume()` replays the buffer
 * in order. Lets a test assert pre-open behavior over the real handshake.
 * The underlying link's close spies are exposed directly
 * (`link.daemon.close`, `link.client.close`).
 */
export function createPausableLink() {
  const link = createLink();
  let paused = false;
  interface DirectionFrame {
    to: "daemon" | "client";
    frame: Frame;
  }
  const buffered: DirectionFrame[] = [];

  const hold =
    (to: "daemon" | "client"): Interceptor =>
    (frame) => {
      if (!paused) return frame;
      buffered.push({ to, frame });
      return null;
    };

  link.setToDaemon(hold("daemon"));
  link.setToClient(hold("client"));

  return {
    ...link,
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      const pending = buffered.splice(0, buffered.length);
      for (const { to, frame } of pending) {
        const peer = to === "daemon" ? link.daemon : link.client;
        setTimeout(() => peer.onmessage?.(frame), 0);
      }
    },
    bufferedCount: () => buffered.length,
  };
}
