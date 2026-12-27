import { act } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type {
  DaemonRelayStatus,
  ServerInfoStatusPayload,
  TailscaleStatus,
} from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { SettingsCard } from "@/components/settings";
import { isDisabled, mountWithHost } from "@/test/mount-with-host";
import type { LiveClients } from "./live-clients";
import { RelayRow } from "./relay-row";
import { TailscaleRow } from "./tailscale-row";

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
const LAUNCH_SETTING = "PASEO_RELAY_ENABLED";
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
  statusFails?: boolean;
}) {
  const host = { relay: input.relay ?? CONNECTED };
  const changes: RelayChange[] = [];
  const asked = countCalls();
  const opened = countCalls();
  const { connection } = await mountWithHost({
    serverId: input.serverId,
    features: input.features ?? RELAY_CONTROLS,
    answers: {
      getDaemonStatus: async () => {
        if (input.statusFails) throw new Error("The host cannot read its status");
        return { requestId: "status", relay: host.relay } as DaemonStatus;
      },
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
          onOpenServer={opened.call}
        />
      </SettingsCard>
    ),
  });
  return { connection, changes, asked, opened, host };
}

function relaySwitch(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="switch"][aria-label="Relay"]');
}

function relayState() {
  const toggle = relaySwitch();
  if (!toggle) return null;
  return { on: toggle.getAttribute("aria-checked") === "true", disabled: isDisabled(toggle) };
}

function serverButton(): HTMLElement {
  const button = document.querySelector<HTMLElement>('[role="button"][aria-label="Relay server"]');
  if (!button) throw new Error("The row has no Relay server button");
  return button;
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

  it("follows a connection that a launch setting keeps on", async () => {
    const lock = { lockedBy: "launch", lockedBySource: "--relay" } as const;
    const { host } = await mountRelayRow({
      serverId: "relay-row-locked-on",
      relay: { ...CONNECTED, ...lock, state: "connecting" },
    });
    await expect.poll(rowText).toBe("RelayConnecting... · Set by --relay");
    expect(relayState()).toEqual({ on: true, disabled: true });

    host.relay = { ...CONNECTED, ...lock };
    await expect.poll(rowText).toBe("RelayConnected · Set by --relay");
    expect(relayState()).toEqual({ on: true, disabled: true });
  });

  it("shows the whole of what keeps Relay on when the row is as narrow as a phone", async () => {
    await mountRelayRow({
      serverId: "relay-row-locked-narrow",
      relay: { ...CONNECTED, lockedBy: "launch", lockedBySource: LAUNCH_SETTING, state: "error" },
    });
    await expect.poll(rowText).toBe(`RelayCan't connect · Set by ${LAUNCH_SETTING}`);
    await page.viewport(390, 844);

    const hint = [...document.querySelectorAll('[data-testid="devices-relay-row"] *')].find(
      (element) => element.childElementCount === 0 && element.textContent?.includes(LAUNCH_SETTING),
    );
    if (!hint) throw new Error("The row shows no hint");
    // Text cut to one line overflows its box.
    expect(hint.scrollWidth).toBeLessThanOrEqual(hint.clientWidth);
  });

  it("reads the host once for the Relay and Tailscale rows, and changes only its own part", async () => {
    const serverId = "relay-row-shared";
    let reads = 0;
    const relayAt = (read: number): DaemonRelayStatus => ({
      ...CONNECTED,
      isDefaultEndpoint: false,
      endpoint: `relay-${read}.example.com:443`,
    });
    await mountWithHost({
      serverId,
      features: { relayControls: true, tailscale: true },
      answers: {
        getDaemonStatus: async () => {
          reads += 1;
          const tailscale: TailscaleStatus = {
            ip: "100.64.0.1",
            state: "on",
            address: `100.64.0.${reads}:6767`,
            disconnectsCurrentConnection: false,
          };
          return { requestId: "status", relay: relayAt(reads), tailscale } as DaemonStatus;
        },
        setRelayConfig: async () => ({
          requestId: "change",
          confirmationRequired: false,
          disconnectedSessionCount: 0,
          relay: { ...relayAt(0), enabled: false, state: "off" },
        }),
      },
      element: (
        <SettingsCard testID="card">
          <RelayRow
            serverId={serverId}
            connections={NOBODY}
            onConfirmTurnOff={countCalls().call}
            onOpenServer={countCalls().call}
          />
          <TailscaleRow serverId={serverId} />
        </SettingsCard>
      ),
    });
    const shownReads = () => {
      const text = rowText();
      return {
        relay: /relay-(\d+)\.example/.exec(text)?.[1],
        tailscale: /100\.64\.0\.(\d+):/.exec(text)?.[1],
      };
    };
    await expect.poll(() => shownReads().relay).toBeDefined();
    const { relay, tailscale } = shownReads();
    expect(tailscale).toBe(relay);

    await tapRelaySwitch();
    await expect.poll(rowText).toContain("Off · relay-0.example.com");
    expect(shownReads().tailscale).toBeDefined();
  });

  it("drops a refresh that a change to the other row overtakes", async () => {
    const serverId = "relay-row-refresh-race";
    const host = { tailscale: { state: "off" } as TailscaleStatus };
    const pendingReads: PromiseWithResolvers<void>[] = [];
    let holdReads = false;
    const holdRead = () => {
      const pending = Promise.withResolvers<void>();
      pendingReads.push(pending);
      return pending.promise;
    };
    const answerHeldReads = () => {
      for (const read of pendingReads) read.resolve();
    };
    await mountWithHost({
      serverId,
      features: { relayControls: true, tailscale: true },
      answers: {
        getDaemonStatus: async () => {
          const status = { relay: { ...CONNECTED, state: "error" }, tailscale: host.tailscale };
          if (holdReads) await holdRead();
          return { requestId: "status", ...status } as DaemonStatus;
        },
        setTailscaleEnabled: async () => {
          host.tailscale = { ...host.tailscale, state: "on" };
          return {
            requestId: "change",
            confirmationRequired: false,
            tailscale: host.tailscale,
            extraListeners: [],
          };
        },
      },
      element: (
        <SettingsCard testID="card">
          <RelayRow
            serverId={serverId}
            connections={NOBODY}
            onConfirmTurnOff={countCalls().call}
            onOpenServer={countCalls().call}
          />
          <TailscaleRow serverId={serverId} />
        </SettingsCard>
      ),
    });
    const tailscale = () =>
      document.querySelector<HTMLElement>('[role="switch"][aria-label="Tailscale"]');
    await expect.poll(() => tailscale()?.getAttribute("aria-checked")).toBe("false");

    holdReads = true;
    const refresh = document.querySelector<HTMLElement>('[data-testid="devices-relay-refresh"]');
    await act(async () => refresh?.click());
    await expect.poll(() => pendingReads.length).toBeGreaterThan(0);
    await act(async () => tailscale()?.click());
    await expect.poll(() => tailscale()?.getAttribute("aria-checked")).toBe("true");

    // The refresh answers with what was true before the change. By the next read, still held, the
    // row would have taken that answer.
    const readsBefore = pendingReads.length;
    await act(async () => answerHeldReads());
    await expect.poll(() => pendingReads.length, { timeout: 8_000 }).toBeGreaterThan(readsBefore);
    expect(tailscale()?.getAttribute("aria-checked")).toBe("true");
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

  it.each([
    { name: "on", relay: CONNECTED },
    { name: "off", relay: { ...CONNECTED, enabled: false, state: "off" } },
    { name: "locked", relay: { ...CONNECTED, lockedBy: "launch", lockedBySource: "--relay" } },
  ] as const)("opens the relay server in one tap while Relay is $name", async ({ name, relay }) => {
    const { opened } = await mountRelayRow({ serverId: `relay-row-server-${name}`, relay });
    await expect.poll(() => isDisabled(serverButton())).toBe(false);
    await act(async () => serverButton().click());
    expect(opened.count).toBe(1);
  });

  it("disables the relay server button while the host is away", async () => {
    const { connection } = await mountRelayRow({ serverId: "relay-row-server-offline" });
    await expect.poll(() => isDisabled(serverButton())).toBe(false);
    await act(async () => connection.disconnect());
    await expect.poll(() => isDisabled(serverButton())).toBe(true);
  });

  it("disables the relay server button on an older host", async () => {
    await mountRelayRow({ serverId: "relay-row-server-old", features: {} });
    await expect.poll(relayState).toEqual({ on: true, disabled: true });
    expect(isDisabled(serverButton())).toBe(true);
  });

  it("disables the relay server button while there is no relay status to show", async () => {
    const { opened } = await mountRelayRow({
      serverId: "relay-row-server-unread",
      statusFails: true,
    });
    await expect.poll(() => document.querySelector('[aria-label="Relay server"]')).not.toBeNull();
    expect(isDisabled(serverButton())).toBe(true);
    await act(async () => serverButton().click());
    expect(opened.count).toBe(0);
  });
});
