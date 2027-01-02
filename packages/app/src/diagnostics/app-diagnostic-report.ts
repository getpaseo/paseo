import { DaemonRpcError } from "@getpaseo/client";
import { describeDaemonRpcError } from "@getpaseo/client/internal/daemon-client";
import { RELAY_ROUTE_ID_PATTERN } from "@getpaseo/protocol/connection-offer";
import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { HostRuntimeSnapshot } from "@/runtime/host-runtime";
import type { HostConnection, HostProfile } from "@/types/host-connection";
import { toErrorMessage } from "@/utils/error-messages";
import type { DesktopDiagnosticCollectionResult } from "./desktop-diagnostic-report";

interface DiagnosticEntry {
  label: string;
  value: string;
}

function formatDiagnosticBoolean(value: boolean | undefined): string {
  if (value === undefined) return "unknown";
  return value ? "yes" : "no";
}

export function formatDiagnosticSection(title: string, entries: DiagnosticEntry[]): string {
  return [title, ...entries.map((entry) => `  ${entry.label}: ${entry.value}`)].join("\n");
}

/** A report also says which request the host refused; `message` is only what the host said. */
export function formatDiagnosticError(error: unknown): string {
  return error instanceof DaemonRpcError ? describeDaemonRpcError(error) : toErrorMessage(error);
}

export function formatAppDiagnosticHeader(input: {
  appVersion: string | null;
  platform: string;
  isDesktopApp: boolean;
  hostCount: number;
}): string {
  return formatDiagnosticSection("Paseo app diagnostics", [
    { label: "Collected at", value: new Date().toISOString() },
    { label: "App version", value: input.appVersion ?? "unknown" },
    { label: "Platform", value: input.platform },
    { label: "Desktop app", value: String(input.isDesktopApp) },
    { label: "Saved hosts", value: String(input.hostCount) },
  ]);
}

export interface CollectAppDiagnosticSectionsInput {
  appVersion: string | null;
  platform: string;
  isDesktopApp: boolean;
  hostCount: number;
  collectDesktopSections: (() => Promise<DesktopDiagnosticCollectionResult>) | null;
  onClientStart?: () => void;
  onClientDone?: () => void;
  onDesktopStart?: () => void;
  onDesktopDone?: (status: DesktopDiagnosticCollectionResult["status"]) => void;
}

export async function collectAppDiagnosticSections(
  input: CollectAppDiagnosticSectionsInput,
): Promise<string[]> {
  input.onClientStart?.();
  const sections = [
    formatAppDiagnosticHeader({
      appVersion: input.appVersion,
      platform: input.platform,
      isDesktopApp: input.isDesktopApp,
      hostCount: input.hostCount,
    }),
  ];
  input.onClientDone?.();

  if (input.collectDesktopSections) {
    input.onDesktopStart?.();
    const desktopResult = await input.collectDesktopSections();
    sections.push(...desktopResult.sections);
    input.onDesktopDone?.(desktopResult.status);
  }

  return sections;
}

export function formatHostRuntimeSection(input: {
  host: HostProfile;
  snapshot: HostRuntimeSnapshot | null;
}): string {
  const { host, snapshot } = input;
  const entries: DiagnosticEntry[] = [
    { label: "Server ID", value: host.serverId },
    { label: "Status", value: snapshot?.connectionStatus ?? "not started" },
    {
      label: "Active connection",
      value: snapshot?.activeConnection
        ? describeConnectionKind(snapshot.activeConnection.type)
        : "none",
    },
    { label: "Last online", value: snapshot?.lastOnlineAt ?? "unknown" },
    { label: "Last error", value: snapshot?.lastError ?? "none" },
    {
      label: "Agent directory",
      value: snapshot?.agentDirectoryStatus ?? "unknown",
    },
  ];

  const connectionRows = host.connections.map((connection, index) => {
    const probe = snapshot?.probeByConnectionId.get(connection.id) ?? null;
    const isActive = snapshot?.activeConnectionId === connection.id;
    return {
      label: `Connection ${index + 1}`,
      value: [
        describeConnectionKind(connection.type),
        isActive ? "active" : "inactive",
        probe ? `probe=${probe.status}` : "probe=unknown",
        probe?.status === "available" ? `latency=${Math.round(probe.latencyMs)}ms` : null,
      ]
        .filter(Boolean)
        .join(", "),
    };
  });

  return formatDiagnosticSection(`Host: ${host.label}`, [...entries, ...connectionRows]);
}

export function formatServerInfoSection(serverInfo: ServerInfoStatusPayload | null): string {
  if (!serverInfo) {
    return formatDiagnosticSection("Server info", [{ label: "Status", value: "not received" }]);
  }

  const features = serverInfo.features ? Object.keys(serverInfo.features).sort() : [];
  return formatDiagnosticSection("Server info", [
    { label: "Server ID", value: serverInfo.serverId },
    { label: "Hostname", value: serverInfo.hostname ?? "unknown" },
    { label: "Version", value: serverInfo.version ?? "unknown" },
    {
      label: "Desktop managed",
      value: formatDiagnosticBoolean(serverInfo.desktopManaged),
    },
    { label: "Features", value: features.length > 0 ? features.join(", ") : "none" },
  ]);
}

export function describeConnectionKind(type: HostConnection["type"] | string): string {
  switch (type) {
    case "directTcp":
      return "direct TCP";
    case "directSocket":
      return "local socket";
    case "directPipe":
      return "local pipe";
    case "relay":
      return "relay";
    case "routed":
      return "routed";
    default:
      return "unknown";
  }
}

const RELAY_ROUTE_ID_GLOBAL_PATTERN = new RegExp(
  `\\b${RELAY_ROUTE_ID_PATTERN.source.slice(1, -1)}\\b`,
  "g",
);

export function redactAppDiagnosticReport(report: string, hosts: HostProfile[]): string {
  let redacted = report
    .replace(/paseo:\/\/\S+/gi, "paseo://[redacted]")
    .replace(/(#(?:offer|connect)=)[^\s"']+/gi, "$1[redacted]")
    .replace(RELAY_ROUTE_ID_GLOBAL_PATTERN, "rt-[redacted]")
    .replace(/\b(?:preimage|grant)\.v1\.[^\s"']+/gi, "[redacted]");
  for (const value of collectSensitiveHostValues(hosts)) {
    redacted = redacted.split(value).join("[redacted]");
  }
  return redacted
    .replace(
      /([?&](?:password|invite|token|secret|key|publicKey|daemonPublicKeyB64|route|routeId|routeSecret)=)[^&\s"']+/gi,
      "$1[redacted]",
    )
    .replace(
      /(["']?(?:password|invite|token|secret|authorization|api[_-]?key|daemonPublicKeyB64|relayKey|routeId|routeSecret|secretB64Url)["']?\s*[:=]\s*)("[^"]+"|'[^']+'|[^\s,}]+)/gi,
      "$1[redacted]",
    );
}

function collectSensitiveHostValues(hosts: HostProfile[]): string[] {
  const values = new Set<string>();
  for (const host of hosts) {
    if (host.password) values.add(host.password);
    for (const connection of host.connections) {
      values.add(connection.id);
      if (connection.type === "directTcp") {
        values.add(connection.endpoint);
      } else if (connection.type === "relay") {
        values.add(connection.relayEndpoint);
        values.add(connection.daemonPublicKeyB64);
        if (connection.routeId) {
          values.add(connection.routeId);
        }
      } else if (connection.type === "directSocket" || connection.type === "directPipe") {
        values.add(connection.path);
      }
    }
  }
  return [...values].filter((value) => value.trim().length > 0);
}
