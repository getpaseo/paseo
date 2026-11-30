import {
  buildServiceTunnelExposureId,
  parseServiceTunnelExposureId,
  type TunnelExposure,
  type WorkspaceScriptTunnel,
} from "@getpaseo/protocol/tunnels";
import type { TunnelManager } from "./manager.js";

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
