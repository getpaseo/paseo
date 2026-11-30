import type { TunnelExposure, WorkspaceScriptTunnel } from "@getpaseo/protocol/tunnels";
import { resolveLocalServiceHost } from "../local-service-connection.js";
import type { TunnelManager } from "./manager.js";

// Service tunnels are TunnelManager exposures whose ID names the workspace and
// script they serve. The daemon owns the ID, so stop, exit, and archive can find
// and close the tunnel without asking the client.

export interface ServiceTunnelSlugInput {
  scriptName: string;
  branchName: string | null;
  projectName: string;
}

export interface OpenServiceTunnelInput extends ServiceTunnelSlugInput {
  workspaceId: string;
  providerId: string;
  port: number;
}

const SERVICE_TUNNEL_EXPOSURE_PREFIX = "service:";
const MAX_TUNNEL_SLUG_LENGTH = 63;

export function buildServiceTunnelExposureId(workspaceId: string, scriptName: string): string {
  return `${SERVICE_TUNNEL_EXPOSURE_PREFIX}${workspaceId}:${scriptName}`;
}

export function parseServiceTunnelExposureId(
  exposureId: string,
): { workspaceId: string; scriptName: string } | null {
  if (!exposureId.startsWith(SERVICE_TUNNEL_EXPOSURE_PREFIX)) {
    return null;
  }
  const rest = exposureId.slice(SERVICE_TUNNEL_EXPOSURE_PREFIX.length);
  const separatorIndex = rest.indexOf(":");
  if (separatorIndex <= 0) {
    return null;
  }
  const workspaceId = rest.slice(0, separatorIndex);
  const scriptName = rest.slice(separatorIndex + 1);
  if (!workspaceId || !scriptName) {
    return null;
  }
  return { workspaceId, scriptName };
}

function toTunnelSlugLabel(value: string): string {
  return (
    value
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "untitled"
  );
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function buildServiceTunnelSlug(input: ServiceTunnelSlugInput): string {
  const parts = [toTunnelSlugLabel(input.scriptName)];
  const branchName = input.branchName?.trim() || null;
  const isDefaultBranch = branchName === null || branchName === "main" || branchName === "master";
  if (!isDefaultBranch) {
    parts.push(toTunnelSlugLabel(branchName));
  }
  parts.push(toTunnelSlugLabel(input.projectName));
  const combined = parts.join("--");
  if (combined.length <= MAX_TUNNEL_SLUG_LENGTH) {
    return combined;
  }
  const suffix = fnv1aHex(combined);
  const maxPrefixLength = MAX_TUNNEL_SLUG_LENGTH - suffix.length - 2;
  const prefix = combined.slice(0, maxPrefixLength).replace(/-+$/g, "") || "svc";
  return `${prefix}--${suffix}`;
}

export function toWorkspaceScriptTunnel(exposure: TunnelExposure): WorkspaceScriptTunnel {
  return {
    exposureId: exposure.id,
    providerId: exposure.providerId,
    state: exposure.state,
    url: exposure.url,
    stability: exposure.stability,
    detail: exposure.detail,
    error: exposure.error,
  };
}

export async function openServiceTunnel(
  tunnelManager: Pick<TunnelManager, "expose">,
  input: OpenServiceTunnelInput,
): Promise<TunnelExposure> {
  let host: string;
  try {
    host = await resolveLocalServiceHost(input.port);
  } catch {
    throw new Error(
      `Service '${input.scriptName}' is not accepting connections on port ${input.port}`,
    );
  }
  return await tunnelManager.expose({
    id: buildServiceTunnelExposureId(input.workspaceId, input.scriptName),
    providerId: input.providerId,
    host,
    port: input.port,
    label: input.scriptName,
    slug: buildServiceTunnelSlug(input),
  });
}

export async function closeServiceTunnel(
  tunnelManager: Pick<TunnelManager, "close"> | null | undefined,
  workspaceId: string,
  scriptName: string,
): Promise<boolean> {
  if (!tunnelManager) return false;
  return await tunnelManager.close(buildServiceTunnelExposureId(workspaceId, scriptName));
}

export async function closeWorkspaceServiceTunnels(
  tunnelManager: Pick<TunnelManager, "listExposures" | "close"> | null | undefined,
  workspaceId: string,
): Promise<void> {
  if (!tunnelManager) return;
  const matchingIds = tunnelManager
    .listExposures()
    .filter((exposure) => parseServiceTunnelExposureId(exposure.id)?.workspaceId === workspaceId)
    .map((exposure) => exposure.id);
  if (matchingIds.length === 0) return;
  await Promise.allSettled(matchingIds.map((exposureId) => tunnelManager.close(exposureId)));
}
