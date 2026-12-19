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

const DRAIN_TIMEOUT_MS = 10_000;
const DRAIN_QUIET_TURNS = 3;

/**
 * Core of the test link: two transports wired back to back through an
 * optional interceptor per direction, sharing one pause-aware `deliver()`.
 *
 * Send order is record -> intercept -> deliver(): interceptors apply exactly
 * once, at send time, before the pause check. `deliver()` is the only place
 * that schedules a delivery, and the pause lives there — not in the
 * interceptor chain — so installing an interceptor after the link is paused
 * cannot bypass the pause: frames stay buffered until `resume()`.
 * Delivery stays asynchronous (timer 0) on every path, including the
 * resume drain: synchronous delivery would let a flushed client race ahead
 * of the daemon installing its receiver and break Noise nonce order for
 * protected records replayed after a pause.
 */
function createLinkCore() {
  const toDaemon: TransportMessage[] = [];
  const toClient: TransportMessage[] = [];
  let interceptToDaemon: Interceptor = (frame) => frame;
  let interceptToClient: Interceptor = (frame) => frame;
  let paused = false;
  const buffered: BufferedFrame[] = [];
  let pendingDeliveries = 0;

  function deliver(to: "daemon" | "client", frame: TransportMessage): void {
    if (paused) {
      buffered.push({ to, frame });
      return;
    }
    pendingDeliveries += 1;
    setTimeout(() => {
      pendingDeliveries -= 1;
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

  /**
   * Wait until the link is quiet: no buffered frames and no delivery timers
   * pending for `DRAIN_QUIET_TURNS` consecutive timer-0 turns. This is a
   * quiescence drain, not a formal proof — a delivery whose handler starts
   * new async work that only schedules a send after several macrotasks
   * could outlive it — but sends in these tests chain through microtasks,
   * which settle before the next timer turn. Throws after
   * `DRAIN_TIMEOUT_MS` so a stuck link fails loudly instead of hanging.
   */
  async function drain(): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const quiescence = (async () => {
      let quietTurns = 0;
      while (quietTurns < DRAIN_QUIET_TURNS) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        if (pendingDeliveries === 0 && buffered.length === 0) {
          quietTurns += 1;
        } else {
          quietTurns = 0;
        }
      }
    })();
    try {
      await Promise.race([
        quiescence,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () =>
              reject(
                new Error(
                  `test link drain timed out after ${DRAIN_TIMEOUT_MS}ms ` +
                    `(${pendingDeliveries} deliveries pending, ${buffered.length} frames buffered)`,
                ),
              ),
            DRAIN_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  return {
    link: {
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
    bufferedCount: () => buffered.length,
    drain,
  };
}

/**
 * Two transports wired back to back through an optional interceptor per
 * direction, standing in for a relay that may record, drop, reorder, or
 * rewrite frames. Delivery is asynchronous (timer 0), like a real relay hop.
 * `close` on the client mirrors a browser WebSocket: invalid codes throw.
 */
export function createLink() {
  return createLinkCore().link;
}

export type TestLink = ReturnType<typeof createLink>;

/**
 * A {@link createLink} whose delivery can be paused content-blind: while
 * paused, frames in both directions are buffered without inspecting their
 * contents (no handshake token scraping), and `resume()` replays the buffer
 * in order through the same asynchronous `deliver()`. Interceptor setters
 * stay exposed (synchronous tests need them), but the pause sits in
 * `deliver()`, outside the interceptor chain, so swapping an interceptor
 * while paused cannot disable it. `drain()` waits for quiescence: empty
 * buffer and no pending delivery timers. The underlying link's close spies
 * are exposed directly (`link.daemon.close`, `link.client.close`).
 */
export function createPausableLink() {
  const core = createLinkCore();
  return {
    ...core.link,
    pause: core.pause,
    resume: core.resume,
    bufferedCount: core.bufferedCount,
    drain: core.drain,
  };
}
