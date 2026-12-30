import { act } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import { SettingsCard } from "@/components/settings";
import type { LiveClients } from "@/devices/live-clients";
import { RelayRow } from "@/devices/relay-row";
import { byTestId, isDisabled, mountWithHost, queryTestId } from "@/test/mount-with-host";
import { useRelayServer } from "./relay-server-sheet";

type DaemonStatus = Awaited<ReturnType<DaemonClient["getDaemonStatus"]>>;
type RelayChange = Parameters<DaemonClient["setRelayConfig"]>[0];

const HOSTED: DaemonRelayStatus = {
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
const OWN: DaemonRelayStatus = {
  ...HOSTED,
  endpoint: "relay.example.com:443",
  publicEndpoint: "relay.example.com:443",
  isDefaultEndpoint: false,
};
const SPLIT: DaemonRelayStatus = {
  ...OWN,
  endpoint: "10.0.0.5:8080",
  useTls: false,
};
const NOBODY: LiveClients = { status: "ready", sessions: [] };
const FORBIDDEN: LiveClients = { status: "unavailable", reason: "forbidden" };

function relaySession(name: string, isCurrentSession = false): DaemonSessionSummary {
  return {
    sessionId: name,
    principalId: "owner",
    isCurrentSession,
    name,
    platform: null,
    clientType: "mobile",
    appVersion: "0.23.0",
    transport: "relay",
    permissions: [],
    connectedAt: "2026-12-01T10:00:00.000Z",
    socketCount: 1,
  };
}

const TABLET: LiveClients = { status: "ready", sessions: [relaySession("iPad Pro")] };
const THIS_DEVICE_AND_TABLET: LiveClients = {
  status: "ready",
  sessions: [relaySession("iPad Pro"), relaySession("Pixel 10", true)],
};
const ONLY_THIS_DEVICE: LiveClients = {
  status: "ready",
  sessions: [relaySession("Pixel 10", true)],
};

/** The row and the sheet, held together the way the Devices page holds them. */
function RelayServerHarness({
  serverId,
  connections,
}: {
  serverId: string;
  connections: LiveClients;
}) {
  const { open, sheet } = useRelayServer({ serverId, connections, enabled: true });
  return (
    <>
      <SettingsCard testID="card">
        <RelayRow
          serverId={serverId}
          connections={connections}
          onConfirmTurnOff={open}
          onOpenServer={open}
        />
      </SettingsCard>
      {sheet}
    </>
  );
}

/** Leaves the sheet's body a few pixels high, between its header and its buttons. */
const SHORTER_THAN_WARNING = 220;

/**
 * Settles once a scrollable container moves past its pre-tap `scrollTop` and
 * comes to rest, ignoring any lingering `scrollend` queued by `userEvent.fill`.
 */
const nextScrollEnd = () =>
  new Promise<void>((resolve) => {
    const startScrollTop = new Map<Element, number>();
    for (const element of document.querySelectorAll("*")) {
      if (element.scrollHeight > element.clientHeight) {
        startScrollTop.set(element, element.scrollTop);
      }
    }
    const onScrollEnd = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.scrollHeight <= target.clientHeight) return;
      if (target.scrollTop === startScrollTop.get(target)) return;
      document.removeEventListener("scrollend", onScrollEnd, true);
      resolve();
    };
    document.addEventListener("scrollend", onScrollEnd, { capture: true });
  });

/** Opens the sheet on a host that applies endpoint changes, unless `answer` stands in for it. */
async function openRelayServer(input: {
  serverId: string;
  relay: DaemonRelayStatus;
  connections?: LiveClients;
  /** Devices that connected after the status the app has. */
  arrivesBeforeChange?: number;
  failure?: Error;
  /** The default shows the whole sheet, with a warning under both addresses. */
  windowHeight?: number;
}) {
  const host = { relay: input.relay };
  const changes: RelayChange[] = [];
  const { connection } = await mountWithHost({
    serverId: input.serverId,
    windowHeight: input.windowHeight ?? 1000,
    features: { relayControls: true },
    answers: {
      getDaemonStatus: async () => ({ requestId: "status", relay: host.relay }) as DaemonStatus,
      setRelayConfig: async (change) => {
        changes.push(change);
        if (input.failure) throw input.failure;
        const connectedClientCount = input.arrivesBeforeChange ?? 0;
        const confirmationRequired = connectedClientCount > 0 && !change.confirmed;
        if (confirmationRequired) {
          host.relay = { ...host.relay, connectedClientCount };
        } else {
          const endpoint = change.endpoint ?? HOSTED.endpoint;
          host.relay = {
            ...host.relay,
            endpoint,
            publicEndpoint: change.publicEndpoint ?? endpoint,
            isDefaultEndpoint: endpoint === HOSTED.endpoint,
          };
        }
        return {
          requestId: "change",
          confirmationRequired,
          disconnectedSessionCount: 0,
          relay: host.relay,
        };
      },
    },
    element: (
      <RelayServerHarness serverId={input.serverId} connections={input.connections ?? NOBODY} />
    ),
  });
  await expect.poll(() => isDisabled(byTestId("devices-relay-server"))).toBe(false);
  await act(async () => byTestId("devices-relay-server").click());
  await expect.poll(() => queryTestId("relay-server-sheet")).not.toBeNull();
  return { changes, connection };
}

const textOf = (testID: string) => queryTestId(testID)?.textContent;
const saveDisabled = () => isDisabled(byTestId("relay-server-confirm"));
const tap = (testID: string) => act(async () => byTestId(testID).click());
const type = (testID: string, text: string) =>
  act(async () => userEvent.fill(byTestId(testID), text));
const isOpen = () => queryTestId("relay-server-sheet") !== null;
const inputLocked = (testID: string) => {
  const input = byTestId(testID);
  return input instanceof HTMLInputElement && (input.readOnly || input.disabled);
};

describe("RelayServerSheet", () => {
  it("explains the hosted relay and has nothing to save", async () => {
    await openRelayServer({ serverId: "relay-server-default", relay: HOSTED });
    expect(textOf("relay-server-default")).toContain("relay.paseo.sh (hosted by Paseo)");
    expect(textOf("relay-server-encryption")).toBe(
      "Traffic is end-to-end encrypted. The relay can't read it.",
    );
    expect(document.querySelector('[role="link"]')?.textContent).toContain(
      "How relay encryption works",
    );
    expect(queryTestId("relay-server-endpoint")).toBeNull();
    expect(saveDisabled()).toBe(true);
  });

  it("previews what a custom endpoint stands for, then saves it", async () => {
    const { changes } = await openRelayServer({ serverId: "relay-server-custom", relay: HOSTED });
    await tap("relay-server-custom");
    expect(textOf("relay-server-endpoint-field")).toContain("Enter a relay address");
    expect(saveDisabled()).toBe(true);

    await type("relay-server-endpoint", "relay.mycorp.com:99999");
    expect(textOf("relay-server-endpoint-field")).toContain("Port must be between 1 and 65535");
    expect(saveDisabled()).toBe(true);

    await type("relay-server-endpoint", "ws://relay.mycorp.com");
    expect(textOf("relay-server-endpoint-field")).toContain(
      "Uses ws://relay.mycorp.com:80 (no TLS)",
    );

    await type("relay-server-endpoint", "relay.mycorp.com");
    expect(textOf("relay-server-endpoint-field")).toContain(
      "Uses wss://relay.mycorp.com:443 (TLS)",
    );
    await tap("relay-server-confirm");
    await expect.poll(isOpen).toBe(false);
    expect(changes).toEqual([
      { endpoint: "relay.mycorp.com:443", useTls: true, publicEndpoint: null, confirmed: false },
    ]);
    await expect.poll(() => textOf("card")).toBe("RelayConnected · relay.mycorp.com");
  });

  it("saves with Enter only once there is something to save", async () => {
    const { changes } = await openRelayServer({ serverId: "relay-server-enter", relay: HOSTED });
    await tap("relay-server-custom");
    await type("relay-server-endpoint", "relay.mycorp.com:99999");
    await act(async () => userEvent.keyboard("{Enter}"));
    expect(changes).toEqual([]);
    await type("relay-server-endpoint", "relay.mycorp.com");
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.poll(isOpen).toBe(false);
    expect(changes).toHaveLength(1);
  });

  it("goes back to the hosted relay", async () => {
    const { changes } = await openRelayServer({ serverId: "relay-server-reset", relay: OWN });
    await tap("relay-server-default");
    await tap("relay-server-confirm");
    await expect.poll(isOpen).toBe(false);
    expect(changes).toEqual([{ endpoint: null, confirmed: false }]);
  });

  it("keeps the address for other devices folded until the host has one", async () => {
    await openRelayServer({ serverId: "relay-server-folded", relay: OWN });
    expect(queryTestId("relay-server-public-endpoint")).toBeNull();
    await act(async () =>
      userEvent.click(page.getByRole("button", { name: "Different address for other devices" })),
    );
    expect(textOf("relay-server-public-endpoint-field")).toContain(
      "Invite links will use wss://relay.example.com:443 (TLS)",
    );
  });

  it("opens on a second address, and clearing it drops it", async () => {
    const { changes } = await openRelayServer({ serverId: "relay-server-split", relay: SPLIT });
    expect(textOf("relay-server-public-endpoint-field")).toContain(
      "Invite links will use wss://relay.example.com:443 (TLS)",
    );
    await type("relay-server-public-endpoint", "");
    expect(textOf("relay-server-public-endpoint-field")).toContain(
      "Invite links will use ws://10.0.0.5:8080 (no TLS)",
    );
    await tap("relay-server-confirm");
    await expect.poll(isOpen).toBe(false);
    expect(changes).toEqual([
      { endpoint: "10.0.0.5:8080", useTls: false, publicEndpoint: null, confirmed: false },
    ]);
  });

  it("says what fixed the endpoint and leaves the other address editable", async () => {
    await openRelayServer({
      serverId: "relay-server-endpoint-lock",
      relay: { ...SPLIT, endpointLockedBy: "launch", endpointLockedBySource: "--relay-endpoint" },
    });
    expect(textOf("relay-server-lock")).toBe("Set by --relay-endpoint");
    expect(isDisabled(byTestId("relay-server-default"))).toBe(true);
    expect(isDisabled(byTestId("relay-server-custom"))).toBe(true);
    expect(inputLocked("relay-server-endpoint")).toBe(true);
    expect(inputLocked("relay-server-public-endpoint")).toBe(false);
  });

  it("says what fixed the address for other devices and leaves the endpoint editable", async () => {
    await openRelayServer({
      serverId: "relay-server-public-lock",
      relay: { ...SPLIT, publicEndpointLockedBy: "launch" },
    });
    expect(textOf("relay-server-public-endpoint-field")).toContain(
      "Set by PASEO_RELAY_PUBLIC_ENDPOINT",
    );
    expect(inputLocked("relay-server-public-endpoint")).toBe(true);
    expect(inputLocked("relay-server-endpoint")).toBe(false);
  });

  it.each([
    {
      name: "others need a new invite",
      relay: OWN,
      connections: TABLET,
      endpoint: "relay.mycorp.com",
      warning: "These devices will disconnect and need a new invite link to reconnect.",
      devices: ["iPad ProRelay"],
    },
    {
      name: "this device and others need a new invite",
      relay: OWN,
      connections: THIS_DEVICE_AND_TABLET,
      endpoint: "relay.mycorp.com",
      warning:
        "This device and the devices below will disconnect and need a new invite link to reconnect.",
      devices: ["Pixel 10This device · Relay", "iPad ProRelay"],
    },
    {
      name: "only this device needs a new invite",
      relay: OWN,
      connections: ONLY_THIS_DEVICE,
      endpoint: "relay.mycorp.com",
      warning: "This device will disconnect and need a new invite link to reconnect.",
      devices: ["Pixel 10This device · Relay"],
    },
    {
      name: "others reconnect",
      relay: SPLIT,
      connections: TABLET,
      endpoint: "ws://10.0.0.6:8080",
      warning: "These devices will disconnect briefly while the host reconnects.",
      devices: ["iPad ProRelay"],
    },
    {
      name: "this device and others reconnect",
      relay: SPLIT,
      connections: THIS_DEVICE_AND_TABLET,
      endpoint: "ws://10.0.0.6:8080",
      warning:
        "This device and the devices below will disconnect briefly while the host reconnects.",
      devices: ["Pixel 10This device · Relay", "iPad ProRelay"],
    },
  ])(
    "warns before it disconnects anyone: $name",
    async ({ name, relay, connections, endpoint, warning, devices }) => {
      const { changes } = await openRelayServer({
        serverId: `relay-server-warns-${name}`,
        relay,
        connections,
      });
      expect(queryTestId("relay-server-warning")).toBeNull();
      await type("relay-server-endpoint", endpoint);
      expect(textOf("relay-server-warning")).toBe(warning);
      const rows = [...document.querySelectorAll('[data-testid^="connected-session-"]')];
      expect(rows.map((row) => row.textContent)).toEqual(devices);
      await tap("relay-server-confirm");
      await expect.poll(isOpen).toBe(false);
      expect(changes).toMatchObject([{ confirmed: true }]);
    },
  );

  it("brings the warning into view before Save or Enter can confirm it", async () => {
    const { changes } = await openRelayServer({
      serverId: "relay-server-offscreen",
      windowHeight: 500,
      relay: SPLIT,
      connections: TABLET,
    });
    await type("relay-server-endpoint", "ws://10.0.0.6:8080");
    const warning = page.getByTestId("relay-server-warning");
    await expect.element(warning).not.toBeInViewport();
    await act(async () => userEvent.keyboard("{Enter}"));
    await expect.element(warning).toBeInViewport({ ratio: 1 });
    expect(changes).toEqual([]);

    await tap("relay-server-confirm");
    await expect.poll(isOpen).toBe(false);
    expect(changes).toMatchObject([{ confirmed: true }]);
  });

  it("saves on the second try when the warning is taller than the space for it", async () => {
    const { changes } = await openRelayServer({
      serverId: "relay-server-short-window",
      windowHeight: SHORTER_THAN_WARNING,
      relay: SPLIT,
      connections: TABLET,
    });
    await type("relay-server-endpoint", "ws://10.0.0.6:8080");
    const warning = page.getByTestId("relay-server-warning");
    const revealed = nextScrollEnd();
    await tap("relay-server-confirm");
    await revealed;
    await expect.element(warning).toBeInViewport();
    await expect.element(warning).not.toBeInViewport({ ratio: 1 });
    expect(changes).toEqual([]);

    await tap("relay-server-confirm");
    await expect.poll(isOpen).toBe(false);
    expect(changes).toMatchObject([{ confirmed: true }]);
  });

  it("brings the warning into view when the host asks for a second Save", async () => {
    await openRelayServer({
      serverId: "relay-server-offscreen-stale",
      windowHeight: 500,
      relay: SPLIT,
      arrivesBeforeChange: 1,
    });
    await type("relay-server-endpoint", "ws://10.0.0.6:8080");
    await tap("relay-server-confirm");
    await expect.element(page.getByTestId("relay-server-warning")).toBeInViewport({ ratio: 1 });
  });

  it("counts the devices it may not list", async () => {
    await openRelayServer({
      serverId: "relay-server-count",
      relay: { ...OWN, connectedClientCount: 3 },
      connections: FORBIDDEN,
    });
    await tap("relay-server-default");
    expect(textOf("relay-server-warning")).toBe(
      "These devices will disconnect and need a new invite link to reconnect.",
    );
    expect(textOf("relay-server-device-count")).toBe("3 devices are connected through Relay.");
  });

  it("warns and stays open when a device connected just before Save, then saves", async () => {
    const { changes } = await openRelayServer({
      serverId: "relay-server-stale",
      relay: OWN,
      arrivesBeforeChange: 1,
    });
    await type("relay-server-endpoint", "relay.mycorp.com");
    expect(queryTestId("relay-server-warning")).toBeNull();
    await tap("relay-server-confirm");
    await expect.poll(() => queryTestId("relay-server-warning")).not.toBeNull();
    expect(textOf("relay-server-device-count")).toBe("1 device is connected through Relay.");
    expect(queryTestId("relay-server-error")).toBeNull();

    await tap("relay-server-confirm");
    await expect.poll(isOpen).toBe(false);
    expect(changes.map((change) => change.confirmed)).toEqual([false, true]);
  });

  it("keeps what was typed while the host is away and back", async () => {
    const { connection } = await openRelayServer({ serverId: "relay-server-away", relay: OWN });
    await type("relay-server-endpoint", "relay.mycorp.com");
    await act(async () => connection.disconnect());
    await expect.poll(() => isDisabled(byTestId("devices-relay-server"))).toBe(true);
    expect(textOf("relay-server-endpoint-field")).toContain("relay.mycorp.com");
    await act(async () => connection.reconnect());
    await expect.poll(() => isDisabled(byTestId("devices-relay-server"))).toBe(false);
    expect(textOf("relay-server-endpoint-field")).toContain("relay.mycorp.com");
    expect(saveDisabled()).toBe(false);
  });

  it("says why the host refused and lets the user try again", async () => {
    await openRelayServer({
      serverId: "relay-server-refused",
      relay: OWN,
      failure: new Error("Permission denied"),
    });
    await tap("relay-server-default");
    await tap("relay-server-confirm");
    await expect
      .poll(() => textOf("relay-server-error"))
      .toBe("Couldn't save relay server: Permission denied");
    expect(saveDisabled()).toBe(false);
  });
});
