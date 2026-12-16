import { describe, expect, test } from "vitest";
import {
  formatAppDiagnosticHeader,
  formatHostRuntimeSection,
  formatServerInfoSection,
  redactAppDiagnosticReport,
} from "./app-diagnostic-report";
import { formatForkBuild } from "@/utils/fork-build";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";
import { defaultHostAppearance } from "@/hosts/appearance";

function makeHost(): HostProfile {
  return {
    serverId: "srv-secret",
    password: "tcp-password",
    label: "Secret host",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    preferredConnectionId: "direct:secret.example.test:6767",
    createdAt: "2026-06-25T00:00:00.000Z",
    updatedAt: "2026-06-25T00:00:00.000Z",
    connections: [
      {
        id: "direct:secret.example.test:6767",
        type: "directTcp",
        endpoint: "secret.example.test:6767",
        useTls: true,
      },
      {
        id: "relay:relay.secret.test:443",
        type: "relay",
        relayEndpoint: "relay.secret.test:443",
        useTls: true,
        daemonPublicKeyB64: "daemon-public-key-secret",
      },
      {
        id: "socket:/tmp/paseo-secret.sock",
        type: "directSocket",
        path: "/tmp/paseo-secret.sock",
      },
      {
        id: "pipe:\\\\.\\pipe\\paseo-secret",
        type: "directPipe",
        path: "\\\\.\\pipe\\paseo-secret",
      },
    ],
  };
}

function makeSnapshot(host: HostProfile): HostRuntimeSnapshot {
  return {
    serverId: host.serverId,
    activeConnectionId: "relay:relay.secret.test:443",
    activeConnection: {
      type: "relay",
      endpoint: "relay.secret.test:443",
      display: "relay",
    },
    connectionStatus: "online",
    client: null,
    lastError: null,
    lastOnlineAt: "2026-06-25T00:00:00.000Z",
    agentDirectoryStatus: "ready",
    agentDirectoryError: null,
    hasEverLoadedAgentDirectory: true,
    hasEverSettledConnection: true,
    probeByConnectionId: new Map([
      ["direct:secret.example.test:6767", { status: "available", latencyMs: 42 }],
      ["relay:relay.secret.test:443", { status: "available", latencyMs: 8 }],
    ]),
    clientGeneration: 1,
    connectionEpoch: 1,
  };
}

describe("app diagnostics report", () => {
  test("reports whether the connected daemon is managed by Paseo Desktop", () => {
    const report = formatServerInfoSection({
      status: "server_info",
      serverId: "srv-desktop-managed",
      hostname: "desktop-host.local",
      version: "0.1.108",
      desktopManaged: true,
    });

    expect(report).toContain("Desktop managed: yes");
    expect(report).toContain("Version: 0.1.108");
  });

  test("includes djbclark fork markers in app diagnostic header and server info version", () => {
    const header = formatAppDiagnosticHeader({
      appVersion: "0.21.1",
      platform: "web",
      isDesktopApp: true,
      hostCount: 1,
    });
    expect(header).toContain(`App version: 0.21.1 · ${formatForkBuild()}`);

    const serverReport = formatServerInfoSection({
      status: "server_info",
      serverId: "srv-fork",
      hostname: "fork-host.local",
      version: "0.21.1",
      forkBuild: "djbclark fork 13",
      desktopManaged: true,
    });
    expect(serverReport).toContain("Version: 0.21.1 · djbclark fork 13");
  });

  test("formats connection rows without raw connection details", () => {
    const host = makeHost();
    const snapshot = makeSnapshot(host);

    const report = formatHostRuntimeSection({ host, snapshot });

    expect(report).toContain("Last online: 2026-06-25T00:00:00.000Z");
    expect(report).toContain("direct TCP");
    expect(report).toContain("relay");
    expect(report).toContain("local socket");
    expect(report).toContain("local pipe");
    expect(report).not.toContain("secret.example.test");
    expect(report).not.toContain("relay.secret.test");
    expect(report).not.toContain("daemon-public-key-secret");
    expect(report).not.toContain("/tmp/paseo-secret.sock");
    expect(report).not.toContain("tcp-password");
  });

  test.each(["connecting", "offline", "error"] as const)(
    "does not claim a previously connected host was never online while %s",
    (connectionStatus) => {
      const host = makeHost();
      const snapshot = makeSnapshot(host);
      const report = formatHostRuntimeSection({
        host,
        snapshot: { ...snapshot, connectionStatus, lastOnlineAt: null },
      });

      expect(report).toContain("Last online: unknown");
      expect(report).not.toContain("Last online: never");
    },
  );

  test("does not infer connection history when the runtime has not started", () => {
    const report = formatHostRuntimeSection({ host: makeHost(), snapshot: null });

    expect(report).toContain("Last online: unknown");
  });

  test.each(["online", "error"] as const)(
    "identifies a routed connection while %s",
    (connectionStatus) => {
      const host = makeHost();
      host.connections.push({ id: "routed-origin", type: "routed", originServerId: "srv-origin" });
      const snapshot: HostRuntimeSnapshot = {
        serverId: host.serverId,
        activeConnectionId: "routed-origin",
        activeConnection: { type: "routed", endpoint: "srv-origin", display: "via srv-origin" },
        connectionStatus,
        client: null,
        lastError: connectionStatus === "error" ? "Host disconnected" : null,
        lastOnlineAt: null,
        agentDirectoryStatus: "ready",
        agentDirectoryError: null,
        hasEverLoadedAgentDirectory: true,
        hasEverSettledConnection: true,
        probeByConnectionId: new Map(),
        clientGeneration: 1,
        connectionEpoch: 1,
      };

      const report = formatHostRuntimeSection({ host, snapshot });

      expect(report).toContain("Active connection: routed");
      expect(report).toContain("Connection 5: routed, active, probe=unknown");
      expect(report).toContain(`Status: ${connectionStatus}`);
      expect(report).toContain(`Last error: ${snapshot.lastError ?? "none"}`);
      expect(report).not.toContain("srv-origin");
    },
  );

  test("redacts saved connection secrets from collected daemon and desktop text", () => {
    const host = makeHost();
    const redacted = redactAppDiagnosticReport(
      [
        "Desktop app log tail",
        "secret.example.test:6767",
        "relay.secret.test:443",
        "daemon-public-key-secret",
        "/tmp/paseo-secret.sock",
        "\\\\.\\pipe\\paseo-secret",
        "password=tcp-password",
        "paseo://pairing-secret",
      ].join("\n"),
      [host],
    );

    expect(redacted).not.toContain("secret.example.test");
    expect(redacted).not.toContain("relay.secret.test");
    expect(redacted).not.toContain("daemon-public-key-secret");
    expect(redacted).not.toContain("/tmp/paseo-secret.sock");
    expect(redacted).not.toContain("\\\\.\\pipe\\paseo-secret");
    expect(redacted).not.toContain("tcp-password");
    expect(redacted).not.toContain("pairing-secret");
  });
});
