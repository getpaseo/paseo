import { describe, expect, it } from "vitest";

import {
  createClientChannel,
  createDaemonChannel,
  openClientSecureChannel,
  openDaemonSecureChannel,
} from "./e2ee.js";
import { enqueuePendingSend } from "./pending-sends.js";
import { createLink, type TestLink } from "./test-support/test-links.js";
import { exportPublicKey, generateKeyPair } from "./crypto.js";

/**
 * One pre-open overflow scenario, run against both public clients (secure
 * and legacy) over the shared link: delivery is paused content-blind (no
 * frame contents inspected), the overflow is asserted while the handshake
 * cannot complete, then resume() replays the buffer.
 *
 * The held queue is proven directly through the shared admission helper
 * `enqueuePendingSend`, and the end-to-end boundary after resume() is a
 * completion signal from the daemon side (`allDelivered`, resolved by the
 * push of the 200th frame) — never a timer or a quiescence heuristic. Each
 * factory only opens its pair and returns the client, the daemon promise,
 * the completion signals, and the post-open retry frame; the scenario owns
 * the pause/resume sequence and the assertions on the link's close spies.
 * The factories register `events.onopen` in `onOpened` before `resume()`:
 * secure fires it in `becomeOpen` before the sequential flush, legacy in
 * `handleMessage` before `flushPendingSends`.
 */
interface OverflowClient {
  send(frame: string): Promise<void>;
  isOpen(): boolean;
  close(): void;
}

interface OpenedPair {
  client: OverflowClient;
  daemon: Promise<unknown>;
  received: Array<string | ArrayBuffer>;
  onOpened: Promise<void>;
  allDelivered: Promise<void>;
  retryDelivered: Promise<void>;
  retryFrame: string;
}

type OpenPair = (link: TestLink) => Promise<OpenedPair>;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/**
 * Daemon-side receipt log plus the two deterministic completion signals:
 * `allDelivered` at the 200th push and `retryDelivered` at the 201st. The
 * flush is sequential by construction (one awaited send per frame), so the
 * 200th push implies the whole admitted batch was issued in order.
 */
function createReceivedTracker() {
  const received: Array<string | ArrayBuffer> = [];
  const allDelivered = deferred();
  const retryDelivered = deferred();
  return {
    received,
    allDelivered: allDelivered.promise,
    retryDelivered: retryDelivered.promise,
    onmessage(data: string | ArrayBuffer): void {
      received.push(data);
      if (received.length === 200) {
        allDelivered.resolve();
      } else if (received.length === 201) {
        retryDelivered.resolve();
      }
    },
  };
}

async function runPreOpenOverflowScenario(openPair: OpenPair): Promise<void> {
  const link = createLink();
  link.pause();

  let client: OverflowClient | undefined;
  try {
    const opened = await openPair(link);
    const openedClient = opened.client;
    client = openedClient;
    const { daemon, received, onOpened, allDelivered, retryDelivered, retryFrame } = opened;

    const expected = Array.from({ length: 200 }, (_, i) => `frame-${i}`);
    for (const frame of expected) {
      await expect(openedClient.send(frame)).resolves.toBeUndefined();
    }
    await expect(openedClient.send("frame-200")).rejects.toThrow(/queue full/i);
    expect(openedClient.isOpen()).toBe(false);
    expect(link.daemon.close).not.toHaveBeenCalled();
    expect(link.client.close).not.toHaveBeenCalled();

    // Direct proof of the held queue through the shared admission helper:
    // pure and synchronous, no delivery involved.
    const held: Array<string | ArrayBuffer> = [];
    for (const frame of expected) {
      enqueuePendingSend(held, frame);
    }
    expect(held).toHaveLength(200);
    expect(held).toEqual(expected);
    expect(() => enqueuePendingSend(held, "frame-200")).toThrow(/queue full/i);

    link.resume();
    await Promise.all([daemon, onOpened]);
    await allDelivered;
    // The flush is sequential (await per frame): the 200th push means the
    // whole batch was issued in order. A wrongly queued 201st frame would
    // have been issued during that same flush, ahead of the 200th push and
    // ahead of any post-open retry — and the distinct retry frame below
    // makes any such frame visible at received[200].
    expect(received).toEqual(expected);
    expect(openedClient.isOpen()).toBe(true);

    await expect(openedClient.send(retryFrame)).resolves.toBeUndefined();
    await retryDelivered;
    expect(received[200]).toBe(retryFrame);
    expect(received).toEqual([...expected, retryFrame]);
  } finally {
    // Best-effort cleanup on assertion failure: closing the client stops its
    // hello retry loop (both channels clear it on close:
    // secure-channel.ts onClose -> clearRetry, encrypted-channel.ts onClose ->
    // clearRetry). A close that throws must not mask the original assertion.
    // The daemon is intentionally not closed.
    try {
      client?.close();
    } catch {
      // Ignore: cleanup must never mask the scenario's own result.
    }
  }
}

const openSecurePair: OpenPair = async (link) => {
  const daemonKeyPair = generateKeyPair();
  const tracker = createReceivedTracker();
  const onOpened = deferred();
  const daemon = openDaemonSecureChannel(link.daemon, {
    daemonKeyPair,
    events: { onmessage: tracker.onmessage },
  });
  const client = await openClientSecureChannel(link.client, {
    daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    events: { onopen: () => onOpened.resolve() },
  });
  return {
    client,
    daemon,
    received: tracker.received,
    onOpened: onOpened.promise,
    allDelivered: tracker.allDelivered,
    retryDelivered: tracker.retryDelivered,
    retryFrame: "frame-200-retry",
  };
};

describe("pre-open send queue overflow (shared scenario)", () => {
  it("secure channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(openSecurePair);
  });

  it("legacy encrypted channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(async (link) => {
      const daemonKeyPair = generateKeyPair();
      const tracker = createReceivedTracker();
      const onOpened = deferred();
      const daemon = createDaemonChannel(link.daemon, daemonKeyPair, {
        onmessage: tracker.onmessage,
      });
      const client = await createClientChannel(
        link.client,
        exportPublicKey(daemonKeyPair.publicKey),
        { onopen: () => onOpened.resolve() },
      );
      return {
        client,
        daemon,
        received: tracker.received,
        onOpened: onOpened.promise,
        allDelivered: tracker.allDelivered,
        retryDelivered: tracker.retryDelivered,
        retryFrame: "frame-200-retry",
      };
    });
  });
});
