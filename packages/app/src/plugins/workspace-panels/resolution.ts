import type { TFunction } from "i18next";
import type { PluginExecutionDecision } from "../execution-approval";
import type { PluginPanelParamsSchema, PluginPanelTargetParams } from "@getpaseo/plugin/client";
import { z } from "zod";
import type { EvaluatedPluginWorkspacePanelContribution, InstalledPlugin } from "../types";
import type { SessionState } from "@/stores/session-store";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";
import type { PluginWorkspaceTabTarget } from "@/workspace-tabs/model";

const EMPTY_PARAMS_SCHEMA = z.strictObject({});
const AGENT_ID_SCHEMA = z.string().trim().min(1);

export function hasWorkspacePanelAgent(
  session: Pick<SessionState, "agents" | "agentDetails"> | undefined,
  agentId: string,
  workspaceId: string,
): boolean {
  const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  return (
    Boolean(agent) &&
    normalizeWorkspaceOpaqueId(agent?.workspaceId) === normalizeWorkspaceOpaqueId(workspaceId)
  );
}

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

export function resolvePluginPanelPresentation(
  plugin: InstalledPlugin | null,
  target: PluginWorkspaceTabTarget,
  decision: PluginExecutionDecision | null,
  t: TFunction,
) {
  if (decision === "declined") {
    return {
      label: t("settings.plugins.clientExecution.blockedTitle"),
      tooltip: t("settings.plugins.clientExecution.surfaceBlocked"),
      panel: null,
    };
  }
  const panel = resolvePluginWorkspacePanel(plugin, target);
  if (!plugin || !panel) {
    return {
      label: "Plugin unavailable",
      tooltip: "This plugin panel is unavailable",
      panel: null,
    };
  }
  const label = plugin.i18n.resolve(panel.title, plugin.locale);
  return { label, tooltip: label, panel };
}

export type ParsedPluginPanelParams =
  | { ok: false }
  | { ok: true; context: "workspace"; params: Record<string, string | number> }
  | { ok: true; context: "agent"; agentId: string; params: Record<string, string | number> };

/**
 * Validates `rawParams` against `panel`'s schema (plus required `agentId` for agent panels),
 * rejects non-flat or non-primitive inputs and outputs, and evaluates `panel.identity(params)`
 * on the parsed output. Stores parsed output when the schema is idempotent on it (preserving
 * defaults and generated values across renders and identity checks), falling back to caller input
 * for non-idempotent transforms so transforms only apply once. Returns `null` when rejected.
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
  const isAgent = panel.context === "agent";
  const schema = panel.paramsSchema ?? EMPTY_PARAMS_SCHEMA;

  let agentId: string | undefined;
  let schemaInput: Record<string, unknown> = input;
  if (isAgent) {
    const parsedAgentId = AGENT_ID_SCHEMA.safeParse(input.agentId);
    if (!parsedAgentId.success) return null;
    agentId = parsedAgentId.data;
    const { agentId: _agentId, ...extraInput } = input;
    schemaInput = extraInput;
  }

  const storedInput = extractFlatPrimitiveParams(schemaInput, isAgent);
  if (!storedInput) return null;
  const parsed = schema.safeParse(schemaInput);
  if (!parsed.success) return null;
  const parsedOutput = extractFlatPrimitiveParams(parsed.data, isAgent);
  if (!parsedOutput) return null;

  const qualifiedId = `${pluginId}/${panel.id}`;
  const storedParams = selectStoredPanelParams(schema, storedInput, parsedOutput, isAgent);
  if (panel.context === "agent" && agentId !== undefined) {
    const identityKey = evaluateIdentityKey(
      qualifiedId,
      panel.identity,
      Object.freeze({ ...parsedOutput, agentId }),
    );
    return {
      kind: "plugin",
      pluginId,
      panelId: panel.id,
      context: "agent",
      agentId,
      ...(Object.keys(storedParams).length > 0 ? { params: storedParams } : {}),
      ...(identityKey !== undefined ? { identityKey } : {}),
    };
  }
  const identityKey = evaluateIdentityKey(
    qualifiedId,
    panel.context === "workspace" ? panel.identity : undefined,
    Object.freeze({ ...parsedOutput }),
  );
  return {
    kind: "plugin",
    pluginId,
    panelId: panel.id,
    context: "workspace",
    ...(Object.keys(storedParams).length > 0 ? { params: storedParams } : {}),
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

function selectStoredPanelParams(
  schema: PluginPanelParamsSchema,
  storedInput: Record<string, string | number>,
  parsedOutput: Record<string, string | number>,
  omitAgentId: boolean,
): Record<string, string | number> {
  const reparsed = schema.safeParse(parsedOutput);
  if (!reparsed.success) return storedInput;
  const normalized = extractFlatPrimitiveParams(reparsed.data, omitAgentId);
  if (!normalized) return storedInput;
  return flatParamsEqual(normalized, parsedOutput) ? parsedOutput : storedInput;
}

function flatParamsEqual(
  left: Record<string, string | number>,
  right: Record<string, string | number>,
): boolean {
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => Object.is(left[key], right[key]));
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
