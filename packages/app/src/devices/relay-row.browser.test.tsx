import { act } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonRelayStatus, ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { SettingsCard } from "@/components/settings";
import { isDisabled, mountWithHost } from "@/test/mount-with-host";
import type { LiveClients } from "./live-clients";
import { RelayRow } from "./relay-row";

type DaemonStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;
type RelayChange = Parameters<DaemonClient["setRelayConfig"]>[0];

const RELAY_CONTROLS = { relayControls: true };
const CONNECTED: DaemonRelayStatus = {
  enabled: true,
  endpoint: "relay.paseo.sh:443",
  publicEndpoint: "relay.paseo.sh:443",
  useTls: true,
  publicUseTls: true,
  state: "connected",
  isDefaultEndpoint: true,
  connectedClientCount: 0,
  disconnectsCurrentConnection: false,
};
const NOBODY: LiveClients = { status: "ready", sessions: [] };
const PHONE: DaemonSessionSummary = {
  sessionId: "phone",
  principalId: "owner",
  isCurrentSession: false,
  name: "Pixel 10",
  platform: null,
  clientType: "mobile",
  appVersion: "0.23.0",
  transport: "relay",
  permissions: [],
  connectedAt: "2026-12-01T10:00:00.000Z",
  socketCount: 1,
};

function countCalls() {
  const calls = {
    count: 0,
    call: () => {
      calls.count += 1;
    },
  };
  return calls;
}

/** A host that applies relay changes, and asks first when a client connected behind the row's back. */
async function mountRelayRow(input: {
  serverId: string;
  relay?: DaemonRelayStatus;
  features?: ServerInfoStatusPayload["features"];
  connections?: LiveClients;
  arrivesBeforeChange?: number;
}) {
  const host = { relay: input.relay ?? CONNECTED };
  const changes: RelayChange[] = [];
  const asked = countCalls();
  const { connection } = await mountWithHost({
    serverId: input.serverId,
    features: input.features ?? RELAY_CONTROLS,
    answers: {
      getDaemonStatus: async () => ({ requestId: "status", relay: host.relay }) as DaemonStatus,
      setRelayConfig: async (change) => {
        changes.push(change);
        const connectedClientCount = input.arrivesBeforeChange ?? 0;
        if (connectedClientCount > 0 && !change.confirmed) {
          host.relay = { ...host.relay, connectedClientCount };
          return {
            requestId: "change",
            confirmationRequired: true,
            disconnectedSessionCount: 0,
            relay: host.relay,
          };
        }
        const enabled = change.enabled === true;
        host.relay = { ...host.relay, enabled, state: enabled ? "connected" : "off" };
        return {
          requestId: "change",
          confirmationRequired: false,
          disconnectedSessionCount: 0,
          relay: host.relay,
        };
      },
    },
    element: (
      <SettingsCard testID="card">
        <RelayRow
          serverId={input.serverId}
          connections={input.connections ?? NOBODY}
          onConfirmTurnOff={asked.call}
        />
      </SettingsCard>
    ),
  });
  return { connection, changes, asked };
}

function relaySwitch(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="switch"][aria-label="Relay"]');
}

function relayState() {
  const toggle = relaySwitch();
  if (!toggle) return null;
  return { on: toggle.getAttribute("aria-checked") === "true", disabled: isDisabled(toggle) };
}

function rowText(): string {
  return document.querySelector('[data-testid="card"]')?.textContent ?? "";
}

async function tapRelaySwitch() {
  await act(async () => relaySwitch()?.click());
}

const ON = { on: true, disabled: false };
const OFF = { on: false, disabled: false };

describe("RelayRow", () => {
  it("turns Relay off and on at once when nobody is connected through it", async () => {
    const { changes, asked } = await mountRelayRow({ serverId: "relay-row-toggle" });
    await expect.poll(relayState).toEqual(ON);
    expect(rowText()).toBe("RelayConnected");

    await tapRelaySwitch();
    await expect.poll(relayState).toEqual(OFF);
    expect(rowText()).toBe("RelayOff");

    await tapRelaySwitch();
    await expect.poll(relayState).toEqual(ON);
    expect(changes).toEqual([
      { enabled: false, confirmed: false },
      { enabled: true, confirmed: false },
    ]);
    expect(asked.count).toBe(0);
  });

  it("asks before turning Relay off when a device is connected through it", async () => {
    const { changes, asked } = await mountRelayRow({
      serverId: "relay-row-asks",
      connections: { status: "ready", sessions: [PHONE] },
    });
    await expect.poll(relayState).toEqual(ON);
    await tapRelaySwitch();
    expect(asked.count).toBe(1);
    expect(changes).toEqual([]);
    expect(relayState()).toEqual(ON);
  });

  it("asks from the count alone when it may not list devices", async () => {
    const { changes, asked } = await mountRelayRow({
      serverId: "relay-row-count",
      relay: { ...CONNECTED, connectedClientCount: 1 },
      connections: { status: "unavailable", reason: "forbidden" },
    });
    await expect.poll(relayState).toEqual(ON);
    await tapRelaySwitch();
    expect(asked.count).toBe(1);
    expect(changes).toEqual([]);
  });

  it("stays on and asks when a device connected just before the tap", async () => {
    const { changes, asked } = await mountRelayRow({
      serverId: "relay-row-stale",
      arrivesBeforeChange: 1,
    });
    await expect.poll(relayState).toEqual(ON);
    await tapRelaySwitch();
    await expect.poll(() => asked.count).toBe(1);
    expect(changes).toEqual([{ enabled: false, confirmed: false }]);
    await expect.poll(relayState).toEqual(ON);
  });

  it("shows what an older host reports, with its switch disabled and how to update", async () => {
    const { state: _state, isDefaultEndpoint: _isDefault, ...olderStatus } = CONNECTED;
    await mountRelayRow({ serverId: "relay-row-old", relay: olderStatus, features: {} });
    await expect.poll(relayState).toEqual({ on: true, disabled: true });
    expect(rowText()).toContain("Update this host to control Relay");
    const link = document.querySelector('[role="link"]');
    expect(link?.textContent).toContain("How to update");
  });

  it("keeps its last status and disables the switch while the host is away", async () => {
    const { connection } = await mountRelayRow({ serverId: "relay-row-offline" });
    await expect.poll(relayState).toEqual(ON);

    await act(async () => connection.disconnect());
    await expect.poll(relayState).toEqual({ on: true, disabled: true });
    expect(rowText()).toBe("RelayConnected");

    await act(async () => connection.reconnect());
    await expect.poll(relayState).toEqual(ON);
  });
});
