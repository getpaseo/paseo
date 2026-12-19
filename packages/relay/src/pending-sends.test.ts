import { describe, expect, it, vi } from "vitest";

import {
  createClientChannel,
  createDaemonChannel,
  openClientSecureChannel,
  openDaemonSecureChannel,
  type Transport,
} from "./e2ee.js";
import { exportPublicKey, generateKeyPair } from "./crypto.js";

/**
 * One pre-open overflow scenario, run against both public clients (secure
 * and legacy). The paired transports are paused content-blind: delivery in
 * both directions is buffered without inspecting frame contents, so the
 * handshake cannot complete while the overflow is asserted. resume()
 * replays the buffered frames in order. Frame contents are never inspected,
 * so encoding changes cannot break this scenario.
 */
interface PausableLink {
  daemon: Transport;
  client: Transport;
  pause(): void;
  resume(): void;
  bufferedToClientCount(): number;
  bufferedToDaemonCount(): number;
  clientCloseCalls(): number;
  daemonCloseCalls(): number;
}

function createPausableLink(): PausableLink {
  let paused = false;
  const buffered: Array<() => void> = [];
  const bufferedToClient: Array<() => void> = [];
  const bufferedToDaemon: Array<() => void> = [];

  const makeTransport = (peer: () => Transport, bucket: Array<() => void>): Transport => ({
    send: (data) => {
      const deliver = () => peer().onmessage?.({ data, isBinary: data instanceof ArrayBuffer });
      if (paused) {
        buffered.push(deliver);
        bucket.push(deliver);
        return;
      }
      // Async delivery like a real relay hop: channel bootstrap handlers
      // (hello->ready, becomeOpen flush) interleave through the event loop
      // the same way they do against createLink in secure-channel.test.ts.
      setTimeout(deliver, 0);
    },
    close: vi.fn(),
    onmessage: null,
    onclose: null,
    onerror: null,
  });

  let daemon!: Transport;
  let client!: Transport;
  daemon = makeTransport(() => client, bufferedToClient);
  client = makeTransport(() => daemon, bufferedToDaemon);

  return {
    daemon,
    client,
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
      const pending = buffered.splice(0, buffered.length);
      for (const deliver of pending) setTimeout(deliver, 0);
    },
    bufferedToClientCount: () => bufferedToClient.length,
    bufferedToDaemonCount: () => bufferedToDaemon.length,
    clientCloseCalls: () => (client.close as ReturnType<typeof vi.fn>).mock.calls.length,
    daemonCloseCalls: () => (daemon.close as ReturnType<typeof vi.fn>).mock.calls.length,
  };
}

interface OverflowClient {
  send(frame: string): Promise<void>;
  isOpen(): boolean;
  closeCalls(): number;
  release(): Promise<void>;
  received(): Array<string | ArrayBuffer>;
}

async function runPreOpenOverflowScenario(
  open: (link: PausableLink, releaseHandshake: () => void) => Promise<OverflowClient>,
): Promise<void> {
  const link = createPausableLink();
  link.pause();
  let releaseHandshake!: () => void;
  const handshakeReleased = new Promise<void>((resolve) => {
    releaseHandshake = resolve;
  });
  const scenario = await open(link, releaseHandshake);
  releaseHandshake();
  await handshakeReleased;

  const expected = Array.from({ length: 200 }, (_, i) => `frame-${i}`);
  for (const frame of expected) {
    await expect(scenario.send(frame)).resolves.toBeUndefined();
  }
  await expect(scenario.send("frame-200")).rejects.toThrow(/queue full/i);
  expect(scenario.isOpen()).toBe(false);
  expect(scenario.closeCalls()).toBe(0);

  await scenario.release();
  await vi.waitFor(() => expect(scenario.received()).toHaveLength(200), { timeout: 10_000 });
  expect(scenario.received()).toEqual(expected);
}

describe("pre-open send queue overflow (shared scenario)", () => {
  it("secure channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(async (link, releaseHandshake) => {
      const daemonKeyPair = generateKeyPair();
      const daemonReceived: Array<string | ArrayBuffer> = [];
      const daemonPromise = openDaemonSecureChannel(link.daemon, {
        daemonKeyPair,
        events: { onmessage: (data) => daemonReceived.push(data) },
      });
      const client = await openClientSecureChannel(link.client, {
        daemonPublicKeyB64: exportPublicKey(daemonKeyPair.publicKey),
      });
      return {
        send: (frame) => client.send(frame),
        isOpen: () => client.isOpen(),
        closeCalls: () => link.clientCloseCalls() + link.daemonCloseCalls(),
        release: async () => {
          releaseHandshake();
          link.resume();
          await daemonPromise;
        },
        received: () => daemonReceived,
      };
    });
  });

  it("legacy encrypted channel rejects beyond the cap and delivers queued frames in order", async () => {
    await runPreOpenOverflowScenario(async (link, releaseHandshake) => {
      const daemonKeyPair = generateKeyPair();
      const daemonReceived: Array<string | ArrayBuffer> = [];
      const daemonPromise = createDaemonChannel(link.daemon, daemonKeyPair, {
        onmessage: (data) => daemonReceived.push(data),
      });
      const client = await createClientChannel(
        link.client,
        exportPublicKey(daemonKeyPair.publicKey),
      );
      return {
        send: (frame) => client.send(frame),
        isOpen: () => client.isOpen(),
        closeCalls: () => link.clientCloseCalls() + link.daemonCloseCalls(),
        release: async () => {
          releaseHandshake();
          link.resume();
          await daemonPromise;
        },
        received: () => daemonReceived,
      };
    });
  });
});
