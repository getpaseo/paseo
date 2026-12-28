/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { act, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost, createHeldRead } from "@/test/reconnecting-host";
import { useRelayPairing } from "./use-relay-pairing";

type DaemonStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;

const FEATURES = { daemonStatusRpc: true, relayConfig: true, relayControls: true };

function relayOff(lock: { lockedBy?: "launch"; lockedBySource?: string }): DaemonStatus {
  return {
    requestId: "status",
    relay: {
      enabled: false,
      endpoint: "relay.paseo.sh:443",
      publicEndpoint: "relay.paseo.sh:443",
      useTls: true,
      publicUseTls: true,
      state: "off",
      ...lock,
    },
  } as DaemonStatus;
}

function hostWithRelayOff(
  serverId: string,
  getDaemonStatus: () => Promise<DaemonStatus>,
  features = FEATURES,
) {
  return connectReconnectingHost({
    serverId,
    features,
    answers: {
      getDaemonPairingOffer: async () => ({ requestId: "offer", relayEnabled: false, url: "" }),
      getDaemonStatus,
    },
  });
}

describe("useRelayPairing", () => {
  it("does not offer to turn on Relay that a launch setting keeps off, and names it", async () => {
    const status = createHeldRead<DaemonStatus>();
    const host = await hostWithRelayOff("relay-locked", status.read);
    const { result, renders } = host.render(() => useRelayPairing("relay-locked"));

    await status.started;
    expect(result.current.offer.status).toBe("loading");

    status.resolve(relayOff({ lockedBy: "launch", lockedBySource: "PASEO_RELAY_ENABLED" }));
    await waitFor(() => expect(result.current.offer.status).toBe("ready"));
    expect(result.current.enableRelay.lock).toEqual({ source: "PASEO_RELAY_ENABLED" });
    // No render on the way there offered a button the host would refuse.
    const offeredEnabling = renders.some(
      (render) => render.offer.status === "ready" && render.canConfigureRelay,
    );
    expect(offeredEnabling).toBe(false);
  });

  it("shows a failed lock read to retry instead of offering to turn on Relay", async () => {
    let reachable = false;
    const host = await hostWithRelayOff("relay-lock-unread", async () => {
      if (!reachable) throw new Error("Status unavailable");
      return relayOff({ lockedBy: "launch", lockedBySource: "PASEO_RELAY_ENABLED" });
    });
    const { result, renders } = host.render(() => useRelayPairing("relay-lock-unread"));
    await waitFor(() => expect(result.current.offer.status).toBe("error"), { timeout: 3_000 });

    reachable = true;
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.offer.status).toBe("ready"));
    expect(result.current.enableRelay.lock).toEqual({ source: "PASEO_RELAY_ENABLED" });
    const offeredEnabling = renders.some(
      (render) => render.offer.status === "ready" && render.canConfigureRelay,
    );
    expect(offeredEnabling).toBe(false);
  });

  it("offers to turn on Relay that was turned off in settings", async () => {
    const host = await hostWithRelayOff("relay-off", async () => relayOff({}));
    const { result } = host.render(() => useRelayPairing("relay-off"));
    await waitFor(() => expect(result.current.offer.status).toBe("ready"));
    expect(result.current.enableRelay.lock).toBeNull();
    expect(result.current.canConfigureRelay).toBe(true);
  });

  it("does not wait for a lock from a host without live relay controls", async () => {
    const status = createHeldRead<DaemonStatus>();
    const host = await hostWithRelayOff("relay-old-host", status.read, {
      ...FEATURES,
      relayControls: false,
    });
    const { result } = host.render(() => useRelayPairing("relay-old-host"));
    await waitFor(() => expect(result.current.offer.status).toBe("ready"));
    expect(result.current.canConfigureRelay).toBe(true);
  });
});
