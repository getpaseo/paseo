import { DaemonRpcError } from "@getpaseo/client";
import { describe, expect, test } from "vitest";
import {
  collectAppDiagnosticSections,
  formatDiagnosticError,
  formatHostRuntimeSection,
  formatServerInfoSection,
  redactAppDiagnosticReport,
} from "./app-diagnostic-report";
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
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const otherRouteId = "rt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    host.connections.push({
      id: "relay:wss:relay.secret.test:443",
      type: "relay",
      relayEndpoint: "relay.secret.test:443",
      useTls: true,
      daemonPublicKeyB64: "daemon-public-key-secret",
      routeId,
    });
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
        `route=${otherRouteId}`,
        `route: directTcp`,
        `routeId: ${otherRouteId}`,
        `routeSecret=super-secret-value`,
        `{"routeSecret":"json-route-secret","secretB64Url":"json-secret-b64url"}`,
        `Authorization: Bearer preimage.v1.${"A".repeat(43)}`,
        `tcp://secret.example.test:6767?invite=inv_query_secret`,
        `{"invite":"inv_json_secret"}`,
        `https://app.paseo.sh/#offer=secretOfferPayloadWithInvite`,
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
    expect(redacted).not.toContain(routeId);
    expect(redacted).not.toContain(otherRouteId);
    expect(redacted).not.toContain("inv_query_secret");
    expect(redacted).not.toContain("inv_json_secret");
    expect(redacted).not.toContain("secretOfferPayloadWithInvite");
    expect(redacted).toContain("route: directTcp");
    expect(redacted).not.toContain("super-secret-value");
    expect(redacted).not.toContain("json-route-secret");
    expect(redacted).not.toContain("json-secret-b64url");
    expect(redacted).not.toContain(`preimage.v1.${"A".repeat(43)}`);
  });

  test("reports Desktop app: true without desktop IPC sections when no collector is provided", async () => {
    const sections = await collectAppDiagnosticSections({
      appVersion: "0.23.3",
      platform: "macos",
      isDesktopApp: true,
      hostCount: 1,
      collectDesktopSections: null,
    });

    expect(sections).toHaveLength(1);
    expect(sections[0]).toContain("Desktop app: true");
    expect(sections[0]).toContain("Platform: macos");
  });

  test("appends desktop IPC sections when a collector is provided", async () => {
    const sections = await collectAppDiagnosticSections({
      appVersion: "0.23.3",
      platform: "macos",
      isDesktopApp: true,
      hostCount: 1,
      collectDesktopSections: async () => ({
        status: "done",
        sections: ["Desktop\n  Daemon status: running"],
      }),
    });

    expect(sections).toHaveLength(2);
    expect(sections[0]).toContain("Desktop app: true");
    expect(sections[1]).toContain("Daemon status: running");
  });

  test("says which request the host refused and with what code", () => {
    const refused = new DaemonRpcError({
      requestId: "r1",
      requestType: "diagnostics.request",
      code: "handler_error",
      error: "Request failed: database is locked",
    });

    expect(formatDiagnosticError(refused)).toBe(
      "Request failed: database is locked requestType=diagnostics.request code=handler_error",
    );
    expect(formatDiagnosticError(new Error("Socket closed"))).toBe("Socket closed");
  });
});
