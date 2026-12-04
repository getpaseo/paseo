import type { PluginPanelTargetParams } from "@getpaseo/plugin/client";
import { z } from "zod";
import type { EvaluatedPluginWorkspacePanelContribution, InstalledPlugin } from "../types";
import type { PluginWorkspaceTabTarget } from "@/workspace-tabs/model";

const EMPTY_PARAMS_SCHEMA = z.strictObject({});
const AGENT_ID_SCHEMA = z.string().trim().min(1);

export function resolvePluginWorkspacePanel(
  plugin: InstalledPlugin | null,
  target: PluginWorkspaceTabTarget,
): EvaluatedPluginWorkspacePanelContribution | null {
  return (
    plugin?.workspacePanels.find(
      (panel) => panel.id === target.panelId && panel.context === target.context,
    ) ?? null
  );
}

/**
 * Validates `rawParams` against `panel`'s schema (plus required `agentId` for agent panels),
 * rejects non-flat or non-primitive values, and evaluates `panel.identity(params)` when defined.
 * Returns `null` when `rawParams` is rejected by the panel.
 */
export function buildPluginPanelTarget(
  pluginId: string,
  panel: EvaluatedPluginWorkspacePanelContribution,
  rawParams: unknown,
): PluginWorkspaceTabTarget | null {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    return null;
  }
  const input = rawParams as Record<string, unknown>;
  const schema = panel.paramsSchema ?? EMPTY_PARAMS_SCHEMA;

  if (panel.context === "agent") {
    const parsedAgentId = AGENT_ID_SCHEMA.safeParse(input.agentId);
    if (!parsedAgentId.success) return null;
    const { agentId: _agentId, ...extraInput } = input;
    const parsed = schema.safeParse(extraInput);
    if (!parsed.success) return null;
    const extraParams = extractFlatPrimitiveParams(parsed.data, true);
    if (!extraParams) return null;
    const agentId = parsedAgentId.data;
    const identityKey = evaluateIdentityKey(
      `${pluginId}/${panel.id}`,
      panel.identity,
      Object.freeze({ ...extraParams, agentId }),
    );
    return {
      kind: "plugin",
      pluginId,
      panelId: panel.id,
      context: "agent",
      agentId,
      ...(Object.keys(extraParams).length > 0 ? { params: extraParams } : {}),
      ...(identityKey !== undefined ? { identityKey } : {}),
    };
  }

  const parsed = schema.safeParse(input);
  if (!parsed.success) return null;
  const params = extractFlatPrimitiveParams(parsed.data, false);
  if (!params) return null;
  const identityKey = evaluateIdentityKey(
    `${pluginId}/${panel.id}`,
    panel.identity,
    Object.freeze({ ...params }),
  );
  return {
    kind: "plugin",
    pluginId,
    panelId: panel.id,
    context: "workspace",
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(identityKey !== undefined ? { identityKey } : {}),
  };
}

/**
 * Resolves a workspace panel target with `{}` for parameterless UI launchers.
 * Returns `null` for agent panels or panels whose `params` schema rejects `{}`.
 */
export function resolveParameterlessPluginPanelTarget(
  pluginId: string,
  panel: EvaluatedPluginWorkspacePanelContribution,
): PluginWorkspaceTabTarget | null {
  if (panel.context !== "workspace") return null;
  return buildPluginPanelTarget(pluginId, panel, {});
}

export function describePluginPanelParams(
  target: PluginWorkspaceTabTarget,
): PluginPanelTargetParams {
  if (target.context === "agent") {
    return { ...target.params, agentId: target.agentId };
  }
  return { ...target.params };
}

function extractFlatPrimitiveParams(
  value: unknown,
  omitAgentId: boolean,
): Record<string, string | number> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cleaned: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (omitAgentId && key === "agentId") continue;
    if (entry === undefined) continue;
    if (typeof entry === "string") {
      cleaned[key] = entry;
      continue;
    }
    if (typeof entry === "number" && Number.isFinite(entry)) {
      cleaned[key] = entry;
      continue;
    }
    return null;
  }
  return cleaned;
}

function evaluateIdentityKey<Params>(
  qualifiedPanelId: string,
  identity: ((params: Params) => string) | undefined,
  params: Params,
): string | undefined {
  if (!identity) return undefined;
  const key = identity(params);
  if (typeof key !== "string") {
    throw new Error(`Panel "${qualifiedPanelId}" identity must return a string`);
  }
  return key;
}
