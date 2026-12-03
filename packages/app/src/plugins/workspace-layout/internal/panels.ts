/** Between a plugin's `panelId` and params and the targets the workspace holds. */
import type {
  PluginPanelLocation,
  PluginPanelTarget,
  PluginPanelTargetParams,
} from "@getpaseo/plugin/client";
import { z } from "zod";
import {
  findPublicPanel,
  panelPublicReference,
  type PanelOpenRequest,
} from "@/panels/panel-manifest";
import { panelTargetSupportsHost } from "@/plugins/workspace-panels/locations";
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import type { PluginWorkspaceTabTarget, WorkspaceTabTarget } from "@/workspace-tabs/model";
import { pluginRegistry } from "../../registry";

const PASEO_NAMESPACE = "paseo";
const workspacePanelParams = z.strictObject({});
const agentPanelParams = z.strictObject({ agentId: z.string().trim().min(1) });

export interface ResolvedPanel extends PanelOpenRequest {
  /** Always qualified. */
  panelId: string;
}

/** Throws for a panel that is not registered and for params the panel does not accept. */
export function resolvePanel(
  caller: { serverId: string; pluginId: string },
  input: PluginPanelTarget,
): ResolvedPanel {
  const panelId = input.panelId.includes("/")
    ? input.panelId
    : `${caller.pluginId}/${input.panelId}`;
  const separator = panelId.indexOf("/");
  const namespace = panelId.slice(0, separator);
  const params = input.params ?? {};
  const request =
    namespace === PASEO_NAMESPACE
      ? resolvePaseoPanel(panelId, params)
      : resolvePluginPanel(
          { serverId: caller.serverId, pluginId: namespace, panelId: panelId.slice(separator + 1) },
          params,
        );
  return { ...request, panelId };
}

export function describePanel(target: WorkspaceTabTarget): {
  panelId: string;
  params: PluginPanelTargetParams;
} {
  if (target.kind !== "plugin") return panelPublicReference(target);
  return {
    panelId: `${target.pluginId}/${target.panelId}`,
    params: target.context === "agent" ? { agentId: target.agentId } : {},
  };
}

export function panelLocations(
  serverId: string,
  target: WorkspaceTabTarget,
): PluginPanelLocation[] {
  const locations: PluginPanelLocation[] = [];
  if (panelTargetSupportsHost(serverId, target, "main")) locations.push("workspace");
  if (panelTargetSupportsHost(serverId, target, "explorer")) locations.push("explorer");
  return locations;
}

function resolvePaseoPanel(panelId: string, params: PluginPanelTargetParams): PanelOpenRequest {
  const identity = findPublicPanel(panelId);
  if (!identity) throw notRegistered(panelId);
  const request = identity.fromParams(params);
  if (!request) throw rejectedParams(panelId);
  return request;
}

function resolvePluginPanel(
  reference: { serverId: string; pluginId: string; panelId: string },
  params: PluginPanelTargetParams,
): PanelOpenRequest {
  const { serverId, pluginId, panelId } = reference;
  const qualified = `${pluginId}/${panelId}`;
  const panel = pluginRegistry
    .getSnapshot()
    .find((plugin) => plugin.serverId === serverId && plugin.id === pluginId)
    ?.workspacePanels.find((candidate) => candidate.id === panelId);
  if (!panel) throw notRegistered(qualified);

  const base = { kind: "plugin", pluginId, panelId } as const;
  let target: PluginWorkspaceTabTarget;
  if (panel.context === "agent") {
    const parsed = agentPanelParams.safeParse(params);
    if (!parsed.success) throw rejectedParams(qualified);
    target = { ...base, context: "agent", agentId: parsed.data.agentId };
  } else {
    if (!workspacePanelParams.safeParse(params).success) throw rejectedParams(qualified);
    target = { ...base, context: "workspace" };
  }
  const normalized = normalizeWorkspaceTabTarget(target);
  if (!normalized) throw notRegistered(qualified);
  return { target: normalized };
}

function notRegistered(panelId: string): Error {
  return new Error(`Panel "${panelId}" is not registered`);
}

function rejectedParams(panelId: string): Error {
  return new Error(`Panel "${panelId}" does not accept these params`);
}
