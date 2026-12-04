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

export type ParsedPluginPanelParams =
  | { ok: false }
  | { ok: true; context: "workspace"; params: Record<string, string | number> }
  | { ok: true; context: "agent"; agentId: string; params: Record<string, string | number> };

/**
 * Validates `rawParams` against `panel`'s schema (plus required `agentId` for agent panels),
 * rejects non-flat or non-primitive inputs and outputs, and evaluates `panel.identity(params)`
 * on the parsed output. Stores caller's flat input params on the target so schemas and
 * transforms evaluate once on render/read rather than twice. Returns `null` when rejected.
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
    const storedInput = extractFlatPrimitiveParams(extraInput, true);
    if (!storedInput) return null;
    const parsed = schema.safeParse(extraInput);
    if (!parsed.success) return null;
    const parsedOutput = extractFlatPrimitiveParams(parsed.data, true);
    if (!parsedOutput) return null;
    const agentId = parsedAgentId.data;
    const identityKey = evaluateIdentityKey(
      `${pluginId}/${panel.id}`,
      panel.identity,
      Object.freeze({ ...parsedOutput, agentId }),
    );
    return {
      kind: "plugin",
      pluginId,
      panelId: panel.id,
      context: "agent",
      agentId,
      ...(Object.keys(storedInput).length > 0 ? { params: storedInput } : {}),
      ...(identityKey !== undefined ? { identityKey } : {}),
    };
  }

  const storedInput = extractFlatPrimitiveParams(input, false);
  if (!storedInput) return null;
  const parsed = schema.safeParse(input);
  if (!parsed.success) return null;
  const parsedOutput = extractFlatPrimitiveParams(parsed.data, false);
  if (!parsedOutput) return null;
  const identityKey = evaluateIdentityKey(
    `${pluginId}/${panel.id}`,
    panel.identity,
    Object.freeze({ ...parsedOutput }),
  );
  return {
    kind: "plugin",
    pluginId,
    panelId: panel.id,
    context: "workspace",
    ...(Object.keys(storedInput).length > 0 ? { params: storedInput } : {}),
    ...(identityKey !== undefined ? { identityKey } : {}),
  };
}

const parsedPanelParamsCache = new WeakMap<
  EvaluatedPluginWorkspacePanelContribution,
  WeakMap<PluginWorkspaceTabTarget, ParsedPluginPanelParams>
>();

/**
 * Validates stored params on `target` against `panel`'s current schema once per
 * `(panel, target)` pair and caches the result so repeated layout reads stay stable.
 * Unexpected callback exceptions inside schema transforms are not swallowed.
 */
export function parseRegisteredPluginPanelParams(
  panel: EvaluatedPluginWorkspacePanelContribution,
  target: PluginWorkspaceTabTarget,
): ParsedPluginPanelParams {
  let byTarget = parsedPanelParamsCache.get(panel);
  const cached = byTarget?.get(target);
  if (cached) return cached;

  const computed = computeRegisteredPluginPanelParams(panel, target);
  if (!byTarget) {
    byTarget = new WeakMap();
    parsedPanelParamsCache.set(panel, byTarget);
  }
  byTarget.set(target, computed);
  return computed;
}

function computeRegisteredPluginPanelParams(
  panel: EvaluatedPluginWorkspacePanelContribution,
  target: PluginWorkspaceTabTarget,
): ParsedPluginPanelParams {
  if (target.context !== panel.context) return Object.freeze({ ok: false });
  const schema = panel.paramsSchema ?? EMPTY_PARAMS_SCHEMA;
  if (panel.context === "agent" && target.context === "agent") {
    const parsedAgentId = AGENT_ID_SCHEMA.safeParse(target.agentId);
    if (!parsedAgentId.success) return Object.freeze({ ok: false });
    const parsed = schema.safeParse(target.params ?? {});
    if (!parsed.success) return Object.freeze({ ok: false });
    const params = extractFlatPrimitiveParams(parsed.data, true);
    if (!params) return Object.freeze({ ok: false });
    return Object.freeze({
      ok: true,
      context: "agent",
      agentId: parsedAgentId.data,
      params: Object.freeze(params),
    });
  }
  const parsed = schema.safeParse(target.params ?? {});
  if (!parsed.success) return Object.freeze({ ok: false });
  const params = extractFlatPrimitiveParams(parsed.data, false);
  if (!params) return Object.freeze({ ok: false });
  return Object.freeze({
    ok: true,
    context: "workspace",
    params: Object.freeze(params),
  });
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
