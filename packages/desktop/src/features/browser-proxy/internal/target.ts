import { parseHostTarget, type HostTransportSpec } from "@getpaseo/protocol/host-target";

/** Two targets are equal when they dial the same daemon with the same credentials. */
export function targetsEqual(left: HostTransportSpec, right: HostTransportSpec): boolean {
  return targetIdentity(left) === targetIdentity(right);
}

function targetIdentity(target: HostTransportSpec): string {
  if (typeof target === "string") return JSON.stringify([target]);
  return JSON.stringify([
    target.via,
    target.serverId,
    target.originServerId ?? null,
    target.originPassword ?? null,
  ]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConnection(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    parseHostTarget(value);
    return value.trim();
  } catch {
    return null;
  }
}

/** Validates a target received over IPC from the renderer. */
export function parseBrowserProxyTarget(raw: unknown): HostTransportSpec | null {
  if (!isRecord(raw)) return readConnection(raw);
  const via = readConnection(raw.via);
  const serverId = typeof raw.serverId === "string" ? raw.serverId.trim() : "";
  if (!via || !serverId) return null;
  const originServerId =
    typeof raw.originServerId === "string" && raw.originServerId.trim().length > 0
      ? raw.originServerId.trim()
      : null;
  // Daemon passwords are compared verbatim, so surrounding whitespace is significant.
  const originPassword =
    typeof raw.originPassword === "string" && raw.originPassword.length > 0
      ? raw.originPassword
      : null;
  return {
    via,
    serverId,
    ...(originServerId ? { originServerId } : {}),
    ...(originPassword ? { originPassword } : {}),
  };
}

/** The ticket and the connected host must refer to the same workspace host. */
export function isWorkspaceForwardTarget(serverId: string, target: HostTransportSpec): boolean {
  if (typeof target !== "string") return target.serverId === serverId;
  const host = parseHostTarget(target);
  return (
    host.kind === "ssh" || (!host.socketPath && (!host.offer || host.offer.serverId === serverId))
  );
}
