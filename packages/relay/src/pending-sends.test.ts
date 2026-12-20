import { describe, expect, it } from "vitest";

import {
  type EncryptedChannelEvents,
  createClientChannel,
  createDaemonChannel,
  openClientSecureChannel,
  openDaemonSecureChannel,
} from "./e2ee.js";
import { enqueuePendingSend } from "./pending-sends.js";
import { createLink, deferred, type TestLink } from "./test-support/test-links.js";
import { exportPublicKey, generateKeyPair } from "./crypto.js";

interface OverflowClient {
  send(frame: string): Promise<void>;
  isOpen(): boolean;
  close(): void;
}

type OpenPair = (
  link: TestLink,
  clientEvents: EncryptedChannelEvents,
  daemonEvents: EncryptedChannelEvents,
) => Promise<{ client: OverflowClient; daemon: Promise<unknown> }>;

/**
 * The expected pre-open batch, defined once for every proof in this file.
 * Its length is the test's OWN expectation of the cap — deliberately
 * independent of the production `MAX_PENDING_SENDS`: if the production cap
 * moves, this batch must be updated on purpose, and every count below
 * (tracker signals, queue fills, retry position) derives from it.
 */
const EXPECTED_BATCH: string[] = Array.from({ length: 200 }, (_, i) => `frame-${i}`);

/** The overflowing frame the clients must reject (never delivered). */
const OVERFLOW_FRAME = "frame-200";

/** The distinct post-open retry, asserted at the slot after the batch. */
const RETRY_FRAME = "frame-200-retry";

/**
 * Daemon-side receipt log plus the two deterministic completion signals,
 * derived from the expected batch length: `allDelivered` at the batch-size
 * push and `retryDelivered` at the next one. The flush is sequential by
 * construction (one awaited send per frame), so the batch-size push implies
 * the whole admitted batch was issued in order.
 *
 * `fail(error)` rejects both pending waits with the reported channel error:
 * if a channel opens and then errors halfway through the flush, the remaining
 * frames never arrive, and the scenario fails with the reason instead of
 * waiting for a Vitest timeout. Settling an already-settled deferred is a
 * no-op (promise semantics), so a late error after delivery is inert unless
 * the scenario is awaiting the retry — which is exactly when it matters.
 * The scenario attaches handlers to both promises up front (see the `void`
 * catch taps in `runPreOpenOverflowScenario`) so a rejection that no wait
 * observes yet never surfaces as an unhandled rejection.
 */
function createReceivedTracker() {
  const received: Array<string | ArrayBuffer> = [];
  const allDelivered = deferred();
  const retryDelivered = deferred();
  return {
    received,
    onmessage(data: string | ArrayBuffer): void {
      received.push(data);
      if (received.length === EXPECTED_BATCH.length) {
        allDelivered.resolve();
      } else if (received.length === EXPECTED_BATCH.length + 1) {
        retryDelivered.resolve();
      }
    },
    fail(error: Error): void {
      allDelivered.reject(error);
      retryDelivered.reject(error);
    },
    allDelivered: allDelivered.promise,
    retryDelivered: retryDelivered.promise,
  };
}

async function runPreOpenOverflowScenario(openPair: OpenPair): Promise<void> {
  const link = createLink();
  link.pause();
  const tracker = createReceivedTracker();
  const onOpened = deferred();
  // The open signal can fail too: a handshake that never opens (e.g. the
  // secure client rejecting the daemon's ready frame) reports its error via
  // onerror/onclose and closes without firing onopen, so onOpened must be
  // rejectable for the post-resume wait to end with that error instead of
  // timing out with the cause lost. The catch tap attached before openPair
  // below keeps an early rejection from surfacing as unhandled.
  const failOpen = (error: Error) => {
    onOpened.reject(error);
    tracker.fail(error);
  };
  const retryFrame = RETRY_FRAME;

  let client: OverflowClient | undefined;
  try {
    // Attach rejection handlers now: the tracker may fail before the awaits
    // below subscribe (e.g. an error during the pre-resume awaits), and an
    // observed rejection must never become an unhandled one.
    void onOpened.promise.catch(() => undefined);
    void tracker.allDelivered.catch(() => undefined);
    void tracker.retryDelivered.catch(() => undefined);

    const failures = {
      onerror: failOpen,
      onclose: (code: number, reason: string) =>
        failOpen(new Error(`channel closed before delivery completed (${code} ${reason})`)),
    };
    const { client: openedClient, daemon } = await openPair(
      link,
      { ...failures, onopen: () => onOpened.resolve() },
      { ...failures, onmessage: tracker.onmessage },
    );
    client = openedClient;
    const { received, allDelivered, retryDelivered } = tracker;

    for (const frame of EXPECTED_BATCH) {
      await expect(openedClient.send(frame)).resolves.toBeUndefined();
    }
    await expect(openedClient.send(OVERFLOW_FRAME)).rejects.toThrow(/queue full/i);
    expect(openedClient.isOpen()).toBe(false);
    expect(link.daemon.close).not.toHaveBeenCalled();
    expect(link.client.close).not.toHaveBeenCalled();

    link.resume();
    // One wait for open + delivery: if a handshake or flush error rejects
    // either signal, Promise.all rejects with that error immediately
    // instead of leaving the other await hanging until a Vitest timeout.
    await Promise.all([daemon, onOpened.promise, allDelivered]);
    // The flush is sequential (await per frame): the 200th push means the
    // whole batch was issued in order.
    expect(received).toEqual(EXPECTED_BATCH);
    expect(openedClient.isOpen()).toBe(true);

    await expect(openedClient.send(retryFrame)).resolves.toBeUndefined();
    await retryDelivered;
    expect(received[EXPECTED_BATCH.length]).toBe(retryFrame);
    expect(received).toEqual([...EXPECTED_BATCH, retryFrame]);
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

const openSecurePair: OpenPair = async (link, clientEvents, daemonEvents) => {
  const daemonKeyPair = generateKeyPair();
  const daemon = openDaemonSecureChannel(link.daemon, {
    daemonKeyPair,
    events: daemonEvents,
  });
  const client = await openClientSecureChannel(link.client, {
    daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    events: clientEvents,
  });
  return { client, daemon };
};

describe("enqueuePendingSend admission (standalone)", () => {
  it("admits the 200th frame and leaves the queue unchanged after a throwing 201st call", () => {
    // One queue, one fill over the whole expected batch: the last admitted
    // frame is the boundary admission, and the full-array comparison below
    // catches a missing final frame.
    const held: Array<string | ArrayBuffer> = [];
    for (const frame of EXPECTED_BATCH) {
      enqueuePendingSend(held, frame);
    }

    // At cap the queue is intact, and the throwing call must leave it
    // unchanged — the comparison AFTER the throw is what catches an
    // append-then-throw helper.
    expect(held).toEqual(EXPECTED_BATCH);
    expect(() => enqueuePendingSend(held, OVERFLOW_FRAME)).toThrow(/queue full/i);
    expect(held).toEqual(EXPECTED_BATCH);
  });
});

describe("pre-open send queue overflow (shared scenario)", () => {
  it("secure channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(openSecurePair);
  });

  it("legacy encrypted channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(async (link, clientEvents, daemonEvents) => {
      const daemonKeyPair = generateKeyPair();
      const daemon = createDaemonChannel(link.daemon, daemonKeyPair, daemonEvents);
      const client = await createClientChannel(
        link.client,
        exportPublicKey(daemonKeyPair.publicKey),
        clientEvents,
      );
      return { client, daemon };
    });
  });
});
