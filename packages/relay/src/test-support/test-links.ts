import { vi } from "vitest";

import type { Transport, TransportMessage } from "../encrypted-channel.js";

export type Interceptor = (frame: TransportMessage) => TransportMessage | null;

function toFrame(data: string | ArrayBuffer): TransportMessage {
  return { data, isBinary: data instanceof ArrayBuffer };
}

interface BufferedFrame {
  to: "daemon" | "client";
  frame: TransportMessage;
}

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((r, rej) => {
    resolve = r;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Two transports wired back to back through an optional interceptor per
 * direction, standing in for a relay that may record, drop, reorder, or
 * rewrite frames. Delivery is asynchronous (timer 0), like a real relay hop.
 * `close` on the client mirrors a browser WebSocket: invalid codes throw.
 *
 * Send order is record -> intercept -> deliver(): interceptors apply exactly
 * once, at send time, before the pause check. `deliver()` is the only place
 * that schedules a delivery, and the pause lives there — not in the
 * interceptor chain — so installing an interceptor after the link is paused
 * cannot bypass the pause: frames stay buffered until `resume()`. Pause is
 * content-blind (no frame contents inspected), and `resume()` replays the
 * buffer in order through the same asynchronous `deliver()`. Delivery stays
 * asynchronous (timer 0) on every path, including the resume replay:
 * synchronous delivery would let a flushed client race ahead of the daemon
 * installing its receiver and break Noise nonce order for protected records
 * replayed after a pause. The link is born unpaused; synchronous tests never
 * call `pause()`/`resume()`.
 */
export function createLink() {
  const toDaemon: TransportMessage[] = [];
  const toClient: TransportMessage[] = [];
  let interceptToDaemon: Interceptor = (frame) => frame;
  let interceptToClient: Interceptor = (frame) => frame;
  let paused = false;
  const buffered: BufferedFrame[] = [];

  function deliver(to: "daemon" | "client", frame: TransportMessage): void {
    if (paused) {
      buffered.push({ to, frame });
      return;
    }
    setTimeout(() => {
      const peer = to === "daemon" ? daemon : client;
      peer.onmessage?.(frame);
    }, 0);
  }

  const daemon: Transport = {
    send: vi.fn((data: string | ArrayBuffer) => {
      const recorded = toFrame(data);
      toClient.push(recorded);
      const frame = interceptToClient(recorded);
      if (frame) deliver("client", frame);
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
      if (frame) deliver("daemon", frame);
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
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      const pending = buffered.splice(0, buffered.length);
      for (const { to, frame } of pending) {
        deliver(to, frame);
      }
    },
  };
}

export type TestLink = ReturnType<typeof createLink>;
