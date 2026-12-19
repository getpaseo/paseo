import { describe, expect, it } from "vitest";

import {
  createClientChannel,
  createDaemonChannel,
  openClientSecureChannel,
  openDaemonSecureChannel,
} from "./e2ee.js";
import { createPausableLink, type TestLink } from "./test-support/test-links.js";
import { exportPublicKey, generateKeyPair } from "./crypto.js";

/**
 * One pre-open overflow scenario, run against both public clients (secure
 * and legacy) over the shared pausable link: delivery is paused
 * content-blind (no frame contents inspected), the overflow is asserted
 * while the handshake cannot complete, then resume() replays the buffer.
 * Each factory only opens its pair and returns the client plus the daemon
 * promise; the scenario owns the pause/resume sequence and the assertions
 * on the link's close spies.
 */
interface OverflowClient {
  send(frame: string): Promise<void>;
  isOpen(): boolean;
}

interface OpenedPair {
  client: OverflowClient;
  daemon: Promise<unknown>;
  received: Array<string | ArrayBuffer>;
}

type OpenPair = (link: TestLink) => Promise<OpenedPair>;

async function runPreOpenOverflowScenario(openPair: OpenPair): Promise<void> {
  const link = createPausableLink();
  link.pause();

  const { client, daemon, received } = await openPair(link);

  const expected = Array.from({ length: 200 }, (_, i) => `frame-${i}`);
  for (const frame of expected) {
    await expect(client.send(frame)).resolves.toBeUndefined();
  }
  await expect(client.send("frame-200")).rejects.toThrow(/queue full/i);
  expect(client.isOpen()).toBe(false);
  expect(link.daemon.close).not.toHaveBeenCalled();
  expect(link.client.close).not.toHaveBeenCalled();

  link.resume();
  await daemon;
  // Drain to quiescence before comparing the full array: a length poll could
  // pass at 200 while a wrongly queued 201st frame is still in flight, but
  // after drain() every delivery has landed, so an extra frame would make
  // `received` longer than `expected` and fail the equality below.
  await link.drain();
  expect(received).toEqual(expected);
}

const openSecurePair: OpenPair = async (link) => {
  const daemonKeyPair = generateKeyPair();
  const received: Array<string | ArrayBuffer> = [];
  const daemon = openDaemonSecureChannel(link.daemon, {
    daemonKeyPair,
    events: { onmessage: (data) => received.push(data) },
  });
  const client = await openClientSecureChannel(link.client, {
    daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
  });
  return { client, daemon, received };
};

describe("pre-open send queue overflow (shared scenario)", () => {
  it("secure channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(openSecurePair);
  });

  it("legacy encrypted channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(async (link) => {
      const daemonKeyPair = generateKeyPair();
      const received: Array<string | ArrayBuffer> = [];
      const daemon = createDaemonChannel(link.daemon, daemonKeyPair, {
        onmessage: (data) => received.push(data),
      });
      const client = await createClientChannel(
        link.client,
        exportPublicKey(daemonKeyPair.publicKey),
      );
      return { client, daemon, received };
    });
  });
});
