import { afterEach, describe, expect, test } from "vitest";
import pino from "pino";
import { createRelayRuntime, type RelayRuntime, type RelayRuntimeConfig } from "./relay-runtime.js";
import type { RelayTransportStatus, startRelayTransport } from "./relay-transport.js";

const RELAY_A: RelayRuntimeConfig = {
  enabled: true,
  endpoint: "a.example.test:443",
  publicEndpoint: "a.example.test:443",
  useTls: true,
  publicUseTls: true,
};
const RELAY_B: RelayRuntimeConfig = {
  ...RELAY_A,
  endpoint: "b.example.test:443",
  publicEndpoint: "b.example.test:443",
};
const OFF: RelayRuntimeConfig = { ...RELAY_A, enabled: false };

const runtimes: RelayRuntime[] = [];

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.stop()));
});

/** A runtime on fake relays, with every start, disconnect, and stop in the order it happened. */
function startRuntime(
  config: RelayRuntimeConfig,
  options: { clients?: number; refuse?: string } = {},
) {
  const events: string[] = [];
  const connected: RelayTransportStatus = { state: "connected", lastError: null };
  const startTransport: typeof startRelayTransport = ({ relayEndpoint }) => {
    if (relayEndpoint === options.refuse) throw new Error("Invalid relay endpoint");
    events.push(`start ${relayEndpoint}`);
    return {
      status: () => connected,
      async stop() {
        events.push(`stop ${relayEndpoint}`);
      },
    };
  };
  const runtime = createRelayRuntime({
    config,
    logger: pino({ level: "silent" }),
    attachSocket: async () => undefined,
    clients: {
      count: () => options.clients ?? 0,
      disconnect: () => events.push("disconnect clients"),
    },
    serverId: "relay-runtime-test",
    startTransport,
  });
  runtimes.push(runtime);
  runtime.start();
  return { runtime, events };
}

/** Resolves after the switch that `reconfigure` scheduled, because immediates run in order. */
function switched(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("RelayRuntime", () => {
  test("reports the change at once and drops clients on the next turn", async () => {
    const { runtime, events } = startRuntime(RELAY_A, { clients: 2 });
    expect(runtime.status()).toEqual({
      state: "connected",
      lastError: null,
      connectedClientCount: 2,
    });

    runtime.reconfigure(OFF);

    expect(runtime.status()).toEqual({ state: "off", lastError: null, connectedClientCount: 0 });
    expect(events).toEqual(["start a.example.test:443"]);

    await switched();
    expect(events).toEqual([
      "start a.example.test:443",
      "disconnect clients",
      "stop a.example.test:443",
    ]);
  });

  test("moves to another relay", async () => {
    const { runtime, events } = startRuntime(RELAY_A);

    runtime.reconfigure(RELAY_B);
    expect(runtime.status().state).toBe("connecting");
    await switched();

    expect(events).toEqual([
      "start a.example.test:443",
      "disconnect clients",
      "stop a.example.test:443",
      "start b.example.test:443",
    ]);
    expect(runtime.getConfig()).toEqual(RELAY_B);
  });

  test("keeps the connection when only the public address changes", async () => {
    const { runtime, events } = startRuntime(RELAY_A);
    const next = { ...RELAY_A, publicEndpoint: "edge.example.test:443" };

    expect(runtime.interruptsClients(next)).toBe(false);
    runtime.reconfigure(next);
    await switched();

    expect(events).toEqual(["start a.example.test:443"]);
    expect(runtime.getConfig().publicEndpoint).toBe("edge.example.test:443");
  });

  test("keeps the connection when a change is rolled back before it takes effect", async () => {
    const { runtime, events } = startRuntime(RELAY_A);

    runtime.reconfigure(OFF);
    runtime.reconfigure(RELAY_A);
    await switched();

    expect(events).toEqual(["start a.example.test:443"]);
    expect(runtime.status().state).toBe("connected");
  });

  test("turning the relay on interrupts nobody", async () => {
    const { runtime, events } = startRuntime(OFF);
    expect(events).toEqual([]);

    expect(runtime.interruptsClients(RELAY_A)).toBe(false);
    runtime.reconfigure(RELAY_A);
    await switched();

    expect(events).toEqual(["start a.example.test:443"]);
  });

  test("reports a relay that could not be started and recovers on the next change", async () => {
    const { runtime, events } = startRuntime(RELAY_A, { refuse: RELAY_B.endpoint });

    runtime.reconfigure(RELAY_B);
    await switched();
    expect(runtime.status()).toEqual({
      state: "error",
      lastError: "Invalid relay endpoint",
      connectedClientCount: 0,
    });

    runtime.reconfigure(RELAY_A);
    await switched();
    expect(runtime.status().state).toBe("connected");
    expect(events.filter((event) => event.startsWith("start"))).toHaveLength(2);
  });

  test("does not dial after the daemon stops", async () => {
    const { runtime, events } = startRuntime(RELAY_A);

    runtime.reconfigure(RELAY_B);
    await runtime.stop();
    await switched();

    expect(events).toEqual(["start a.example.test:443", "stop a.example.test:443"]);
  });
});
