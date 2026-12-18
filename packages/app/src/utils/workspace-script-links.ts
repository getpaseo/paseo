import { parseHostPort } from "@getpaseo/protocol/daemon-endpoints";
import type {
  WorkspaceScriptPayload,
  WorkspaceLaunchEndpointPayload,
} from "@getpaseo/protocol/messages";
import type { ActiveConnection } from "@/runtime/host-runtime";

export interface WorkspaceScriptLinkTarget {
  label: string;
  url: string;
}

function isLoopbackHost(host: string): boolean {
  const normalizedHost = host.trim().toLowerCase();
  return (
    normalizedHost === "localhost" || normalizedHost === "127.0.0.1" || normalizedHost === "::1"
  );
}

export function stripUrlProtocol(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

function buildLocalServiceUrl(
  activeConnection: ActiveConnection | null,
  port: number | null,
): string | null {
  if (port === null) return null;
  if (activeConnection?.type !== "directTcp") {
    return `http://localhost:${port}`;
  }
  try {
    const { host, isIpv6 } = parseHostPort(activeConnection.endpoint);
    let base = host;
    if (isLoopbackHost(host)) {
      base = "localhost";
    } else if (isIpv6) {
      base = `[${host}]`;
    }
    return `http://${base}:${port}`;
  } catch {
    return `http://localhost:${port}`;
  }
}

export function resolveWorkspaceScriptLink(input: {
  script: WorkspaceScriptPayload;
  activeConnection: ActiveConnection | null;
}): WorkspaceScriptLinkTarget | null {
  const { script, activeConnection } = input;
  if (script.type !== "service" || script.lifecycle !== "running") {
    return null;
  }

  const url = buildLocalServiceUrl(activeConnection, script.port);
  if (!url) return null;
  return { label: stripUrlProtocol(url), url };
}

export type WorkspaceScriptLinkKind = "public" | "paseo" | "direct";

export interface ResolvedWorkspaceScriptLink {
  primary: LaunchLinkTarget | null;
  targets: LaunchLinkTarget[];
}

function isLocalOnlyUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return isLoopbackHost(hostname) || hostname.endsWith(".localhost");
  } catch {
    return true;
  }
}

function isRemoteDirectTcpConnection(activeConnection: ActiveConnection | null): boolean {
  if (activeConnection?.type !== "directTcp") return false;
  try {
    return !isLoopbackHost(parseHostPort(activeConnection.endpoint).host);
  } catch {
    return false;
  }
}

function addTarget(
  targets: LaunchLinkTarget[],
  kind: WorkspaceScriptLinkKind,
  url: string | null | undefined,
): void {
  if (!url || targets.some((target) => target.url === url)) return;
  targets.push({ kind, label: stripUrlProtocol(url), url });
}

function resolveServiceLinkTargets(input: {
  port: number | null;
  localProxyUrl?: string | null;
  publicProxyUrl?: string | null;
  proxyUrl?: string | null;
  activeConnection: ActiveConnection | null;
  includeLocalProxy?: boolean;
}): LaunchLinkTarget[] {
  const {
    activeConnection,
    includeLocalProxy = true,
    localProxyUrl: explicitLocalProxyUrl,
    port,
    proxyUrl,
  } = input;
  // COMPAT(workspaceScriptSplitUrls): added in v0.2.0, remove after 2027-01-21.
  // Old daemons only send proxyUrl, so classify it by reachability.
  const localProxyUrl = explicitLocalProxyUrl ?? (isLocalOnlyUrl(proxyUrl) ? proxyUrl : null);
  const publicProxyUrl = input.publicProxyUrl ?? (!isLocalOnlyUrl(proxyUrl) ? proxyUrl : null);

  const targets: LaunchLinkTarget[] = [];
  addTarget(targets, "public", publicProxyUrl);
  if (includeLocalProxy) addTarget(targets, "paseo", localProxyUrl);
  addTarget(targets, "direct", buildLocalServiceUrl(activeConnection, port));
  return targets;
}

export function resolveWorkspaceLaunchEndpointLink(input: {
  endpoint: WorkspaceLaunchEndpointPayload;
  activeConnection: ActiveConnection | null;
  inAppRemotePreview?: boolean;
}): ResolvedWorkspaceScriptLink {
  const { endpoint, activeConnection } = input;
  if (endpoint.protocol === "tcp") {
    return { primary: null, targets: [] };
  }
  if (input.inAppRemotePreview) {
    const targets: LaunchLinkTarget[] = [];
    addTarget(targets, "direct", `http://localhost:${endpoint.port}`);
    const publicUrl = endpoint.publicProxyUrl ?? endpoint.proxyUrl;
    if (!isLocalOnlyUrl(publicUrl)) addTarget(targets, "public", publicUrl);
    return { primary: targets[0] ?? null, targets };
  }

  const requiresPublicRoute =
    activeConnection?.type === "relay" || activeConnection?.type === "remoteSsh";
  const targets = resolveServiceLinkTargets({
    ...endpoint,
    activeConnection,
    // A .localhost proxy is resolved by the device, not the remote daemon. For a direct
    // connection to another host, offer only routes reachable from the client device.
    includeLocalProxy: !isRemoteDirectTcpConnection(activeConnection),
  });
  // Relay and SSH transport the daemon API, not arbitrary service ports. Until a
  // service tunnel exists, only an explicitly reachable public URL can be opened.
  const reachableTargets = requiresPublicRoute
    ? targets.filter((target) => target.kind === "public" && !isLocalOnlyUrl(target.url))
    : targets;
  return { primary: reachableTargets[0] ?? null, targets: reachableTargets };
}

export interface LaunchLinkTarget extends WorkspaceScriptLinkTarget {
  kind: WorkspaceScriptLinkKind;
}
