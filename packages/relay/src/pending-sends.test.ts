import { describe, expect, it } from "vitest";

import {
  createClientChannel,
  createDaemonChannel,
  openClientSecureChannel,
  openDaemonSecureChannel,
} from "./e2ee.js";
import { enqueuePendingSend } from "./pending-sends.js";
import { createLink, deferred, type TestLink } from "./test-support/test-links.js";
import { exportPublicKey, generateKeyPair } from "./crypto.js";

/**
 * One pre-open overflow scenario, run against both public clients (secure
 * and legacy) over the shared link: delivery is paused content-blind (no
 * frame contents inspected), the overflow is asserted while the handshake
 * cannot complete, then resume() replays the buffer.
 *
 * The scenario owns the receipt tracker, the open signal, and the post-open
 * retry frame; each adapter only wires the scenario's hooks into its daemon
 * and client and returns the client and the daemon promise. The
 * `events.onopen` hook fires before the queued flush in both channels
 * (secure in `becomeOpen`, legacy in `handleMessage` before
 * `flushPendingSends`), but completion is awaited through the tracker's
 * `allDelivered` signal — never a timer or a quiescence heuristic.
 *
 * The guarantee that no extra frame is queued on overflow is proven by the
 * standalone `enqueuePendingSend` test below (pure helper, compared after
 * the throwing call). This scenario proves the public rejection, the
 * ordered receipt of the admitted batch, and the post-open retry — not
 * queue non-mutation.
 */
interface OverflowClient {
  send(frame: string): Promise<void>;
  isOpen(): boolean;
  close(): void;
}

type OpenPair = (
  link: TestLink,
  hooks: { onmessage: (data: string | ArrayBuffer) => void; onopen: () => void },
) => Promise<{ client: OverflowClient; daemon: Promise<unknown> }>;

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
    onmessage(data: string | ArrayBuffer): void {
      received.push(data);
      if (received.length === 200) {
        allDelivered.resolve();
      } else if (received.length === 201) {
        retryDelivered.resolve();
      }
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
  const retryFrame = "frame-200-retry";

  let client: OverflowClient | undefined;
  try {
    const { client: openedClient, daemon } = await openPair(link, {
      onmessage: tracker.onmessage,
      onopen: () => onOpened.resolve(),
    });
    client = openedClient;
    const { received, allDelivered, retryDelivered } = tracker;

    const expected = Array.from({ length: 200 }, (_, i) => `frame-${i}`);
    for (const frame of expected) {
      await expect(openedClient.send(frame)).resolves.toBeUndefined();
    }
    await expect(openedClient.send("frame-200")).rejects.toThrow(/queue full/i);
    expect(openedClient.isOpen()).toBe(false);
    expect(link.daemon.close).not.toHaveBeenCalled();
    expect(link.client.close).not.toHaveBeenCalled();

    link.resume();
    await Promise.all([daemon, onOpened.promise]);
    await allDelivered;
    // The flush is sequential (await per frame): the 200th push means the
    // whole batch was issued in order.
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

const openSecurePair: OpenPair = async (link, hooks) => {
  const daemonKeyPair = generateKeyPair();
  const daemon = openDaemonSecureChannel(link.daemon, {
    daemonKeyPair,
    events: { onmessage: hooks.onmessage },
  });
  const client = await openClientSecureChannel(link.client, {
    daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
    events: { onopen: hooks.onopen },
  });
  return { client, daemon };
};

describe("enqueuePendingSend admission (standalone)", () => {
  it("admits the 200th frame and leaves the queue unchanged after a throwing 201st call", () => {
    // Below-cap edge: the 200th frame is admitted.
    const belowCap: Array<string | ArrayBuffer> = [];
    for (let i = 0; i < 199; i += 1) {
      enqueuePendingSend(belowCap, `frame-${i}`);
    }
    enqueuePendingSend(belowCap, "frame-199");
    expect(belowCap).toHaveLength(200);
    expect(belowCap[199]).toBe("frame-199");

    // At cap: the throwing call must leave the queue untouched — the
    // comparison happens AFTER the throw, so an append-then-throw helper
    // would fail here.
    const held: Array<string | ArrayBuffer> = [];
    const expected = Array.from({ length: 200 }, (_, i) => `frame-${i}`);
    for (const frame of expected) {
      enqueuePendingSend(held, frame);
    }
    expect(held).toEqual(expected);
    expect(() => enqueuePendingSend(held, "frame-200")).toThrow(/queue full/i);
    expect(held).toEqual(expected);
  });
});

describe("pre-open send queue overflow (shared scenario)", () => {
  it("secure channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(openSecurePair);
  });

  it("legacy encrypted channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(async (link, hooks) => {
      const daemonKeyPair = generateKeyPair();
      const daemon = createDaemonChannel(link.daemon, daemonKeyPair, {
        onmessage: hooks.onmessage,
      });
      const client = await createClientChannel(
        link.client,
        exportPublicKey(daemonKeyPair.publicKey),
        { onopen: hooks.onopen },
      );
      return { client, daemon };
    });
  });
});
