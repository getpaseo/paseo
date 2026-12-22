import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Logger } from "pino";

import type { AgentModelDefinition } from "../../agent-sdk-types.js";
import type { ClaudeDiscoveryResult, DiscoveredClaudeModel } from "./model-discovery.js";
import {
  CLAUDE_MODEL_FAMILIES,
  STANDARD_BUILT_IN_CLAUDE_ALIASES,
  type ClaudeEffortLevel,
  type ClaudeModelCapabilities,
  buildClaudeCompatAliasDefinitions,
  buildClaudeManifestModelDefinition,
  buildClaudeModelDefinition,
  capabilitiesFromManifestEntry,
  createClaudeModelCapabilities,
  findClaudeManifestEntry,
  formatClaudeModelLabelFromId,
  getClaudeCustomModelEffortLevels,
  getClaudeCustomModelThinkingOptions,
  getClaudeManifestEntries,
  getClaudeManifestModels,
  getClaudeManifestOneMillionSibling,
  isStandardFirstPartyClaudeId,
  normalizeClaudeManifestModelId,
  normalizeClaudeRuntimeModelId as normalizeClaudeManifestRuntimeModelId,
  parseClaudeFamilyVersion,
  supportsIndependentClaudeUltracode,
} from "./model-manifest.js";

export type { ClaudeModelCapabilities };

const CLAUDE_SETTINGS_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
] as const;

const GENERIC_DEFAULT_LABEL_RE = /^default(?:\s*\([^)]*\))?$/i;
const GENERIC_BARE_FAMILY_LABEL_RE = new RegExp(
  `^(?:claude\\s+)?(?:${CLAUDE_MODEL_FAMILIES.join("|")})$`,
  "i",
);
const DATED_FIRST_PARTY_SUFFIX_RE = /^(.+)-\d{8}(\[1m\])?$/i;
const FIRST_PARTY_API_BASE_URL_RE = /^https:\/\/api\.anthropic\.com\/?$/i;
const FAST_MODE_ENV_BLOCKED_REASONS = new Set(["disabled_by_env", "not_first_party"]);

const DISCOVERED_CAPABILITY_KEYS = [
  "supportsEffort",
  "supportedEffortLevels",
  "supportsAdaptiveThinking",
  "supportsFastMode",
  "supportsAutoMode",
  "supportsThinkingOff",
] as const satisfies ReadonlyArray<keyof DiscoveredClaudeModel>;

const EMPTY_CAPABILITIES: ClaudeModelCapabilities = {
  fallbackThinkingOptionId: undefined,
  supportsThinkingDisabled: false,
  supportsFastMode: false,
  supportsUltracode: false,
  contextWindowMaxTokens: undefined,
};

export interface ClaudeSettingsCatalogInfo {
  models: AgentModelDefinition[];
  hasCustomBaseUrl: boolean;
  hasRestrictedModelPicker: boolean;
}

export interface SynthesizeClaudeCatalogInput {
  discovery: ClaudeDiscoveryResult;
  isCustomGatewayEnv?: boolean;
  hasRestrictedSettings?: boolean;
}

export interface ResolvedClaudeCatalog {
  models: AgentModelDefinition[];
  capabilitiesById: ReadonlyMap<string, ClaudeModelCapabilities>;
}

interface MergedDiscoveredRow extends Omit<DiscoveredClaudeModel, "overflow"> {
  id: string;
  isDefault: boolean;
  overflow: boolean;
}

interface CatalogSynthesisContext {
  claudeCodeVersion: string | undefined;
  hasExplicitOverflow: boolean;
  hasCapabilityMetadata: boolean;
  isFirstParty: boolean;
  isUnrestrictedFirstParty: boolean;
  isBuiltInAliasFallback: boolean;
  allowFirstPartyManifestEnrichment: boolean;
  fastModeBlockedByEnv: boolean;
  independentUltracode: boolean;
  maxVersionByFamily: ReadonlyMap<string, readonly [number, number]>;
  dedupedIds: ReadonlySet<string>;
  emittedIds: Set<string>;
  normalizedDiscoveredManifestIds: Set<string>;
  capabilitiesById: Map<string, ClaudeModelCapabilities>;
}

interface BuiltDiscoveredModel {
  definition: AgentModelDefinition;
  capabilities: ClaudeModelCapabilities;
}

export function getClaudeModels(claudeCodeVersion?: string): AgentModelDefinition[] {
  return getClaudeManifestModels(claudeCodeVersion);
}

export function resolveConfiguredClaudeModel(model: AgentModelDefinition): AgentModelDefinition {
  if (model.thinkingOptions !== undefined) return model;

  const manifestModelId = normalizeClaudeManifestModelId(model.id);
  const manifestModel = manifestModelId
    ? getClaudeModels().find((candidate) => candidate.id === manifestModelId)
    : undefined;
  if (manifestModel) {
    return manifestModel.thinkingOptions
      ? { ...model, thinkingOptions: manifestModel.thinkingOptions }
      : model;
  }
  return { ...model, thinkingOptions: getClaudeCustomModelThinkingOptions(model.id) };
}

export function findClaudeModel(
  modelId: string | null | undefined,
): AgentModelDefinition | undefined {
  const normalizedModelId = normalizeClaudeRuntimeModelId(modelId);
  if (!normalizedModelId) {
    return undefined;
  }
  return getClaudeModels().find((model) => model.id === normalizedModelId);
}

export function getClaudeContextWindowMaxTokens(
  modelId: string | null | undefined,
): number | undefined {
  return resolveClaudeContextWindow(modelId);
}

function resolveClaudeContextWindow(
  modelId: string | null | undefined,
  fallbackTokens?: number,
): number | undefined {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.toLowerCase().endsWith("[1m]")) {
    return 1_000_000;
  }
  return (
    findClaudeManifestEntry(trimmed, { allowProviderPrefix: true })?.contextWindowMaxTokens ??
    fallbackTokens
  );
}

/**
 * Synthesize the selectable Claude model catalog and its canonical per-model capability map
 * directly from Claude Code's `initializationResult()`.
 * Returns `null` when discovery yielded no models so the caller falls back to manifest + settings.
 */
export function resolveDiscoveredClaudeCatalog(
  input: SynthesizeClaudeCatalogInput,
): ResolvedClaudeCatalog | null {
  if (input.discovery.models.length === 0) {
    return null;
  }

  const deduped = dedupeDiscoveredRows(input.discovery.models);
  if (deduped.length === 0) {
    return null;
  }

  const ctx = createSynthesisContext(input, deduped);
  const definitions: AgentModelDefinition[] = [];

  for (const row of deduped) {
    const manifestEntry = findClaudeManifestEntry(row.id, {
      allowProviderPrefix: !ctx.isFirstParty,
    });
    if (manifestEntry) {
      ctx.normalizedDiscoveredManifestIds.add(manifestEntry.id);
    }

    const built = buildDiscoveredModelDefinition(row, manifestEntry, ctx);
    recordModel(definitions, built.definition, built.capabilities, ctx);

    if (ctx.allowFirstPartyManifestEnrichment && manifestEntry) {
      appendFirstPartyManifestEnrichment(definitions, built, manifestEntry, ctx);
    }
  }

  if (ctx.isBuiltInAliasFallback) {
    appendBuiltInAliasManifestFallback(definitions, ctx);
  }

  return { models: definitions, capabilitiesById: ctx.capabilitiesById };
}

export function synthesizeDiscoveredClaudeCatalog(
  input: SynthesizeClaudeCatalogInput,
): AgentModelDefinition[] | null {
  return resolveDiscoveredClaudeCatalog(input)?.models ?? null;
}

function recordModel(
  definitions: AgentModelDefinition[],
  definition: AgentModelDefinition,
  capabilities: ClaudeModelCapabilities,
  ctx: CatalogSynthesisContext,
): void {
  definitions.push(definition);
  ctx.emittedIds.add(definition.id);
  ctx.capabilitiesById.set(definition.id, capabilities);
}

function createSynthesisContext(
  input: SynthesizeClaudeCatalogInput,
  deduped: readonly MergedDiscoveredRow[],
): CatalogSynthesisContext {
  const { discovery } = input;
  const claudeCodeVersion = discovery.claudeCodeVersion;
  const hasExplicitOverflow = discovery.models.some((row) => row.overflow !== undefined);
  const hasCapabilityMetadata = discovery.models.some(rowCarriesCapabilityMetadata);
  const isFirstParty = discovery.apiProvider === "firstParty";
  const allStandardFirstPartyIds = deduped.every((row) => isStandardFirstPartyClaudeId(row.id));
  const isUnrestrictedFirstParty =
    isFirstParty &&
    !input.isCustomGatewayEnv &&
    !input.hasRestrictedSettings &&
    allStandardFirstPartyIds;
  const isBuiltInAliasFallback =
    isUnrestrictedFirstParty &&
    !hasExplicitOverflow &&
    isBuiltInAliasOnlyDiscovery(discovery.models);

  return {
    claudeCodeVersion,
    hasExplicitOverflow,
    hasCapabilityMetadata,
    isFirstParty,
    isUnrestrictedFirstParty,
    isBuiltInAliasFallback,
    allowFirstPartyManifestEnrichment:
      isUnrestrictedFirstParty && (hasExplicitOverflow || isBuiltInAliasFallback),
    fastModeBlockedByEnv:
      discovery.fastModeDisabledReason !== undefined &&
      FAST_MODE_ENV_BLOCKED_REASONS.has(discovery.fastModeDisabledReason),
    independentUltracode: supportsIndependentClaudeUltracode(claudeCodeVersion),
    maxVersionByFamily: hasExplicitOverflow
      ? new Map()
      : computeMaxVersionByFamily(deduped.map((row) => row.id)),
    dedupedIds: new Set(deduped.map((row) => row.id)),
    emittedIds: new Set<string>(),
    normalizedDiscoveredManifestIds: new Set<string>(),
    capabilitiesById: new Map<string, ClaudeModelCapabilities>(),
  };
}

function buildDiscoveredModelDefinition(
  row: MergedDiscoveredRow,
  manifestEntry: ReturnType<typeof findClaudeManifestEntry>,
  ctx: CatalogSynthesisContext,
): BuiltDiscoveredModel {
  const capabilities = createClaudeModelCapabilities({
    effortLevels: resolveRowEffortLevels(row, ctx.hasCapabilityMetadata, manifestEntry),
    defaultThinkingOptionId: manifestEntry?.defaultThinkingOptionId,
    supportsThinkingDisabled: resolveRowSupportsThinkingDisabled(
      row,
      ctx.hasCapabilityMetadata,
      ctx.isUnrestrictedFirstParty,
      manifestEntry,
    ),
    supportsFastMode: resolveRowSupportsFastMode(
      row,
      ctx.hasCapabilityMetadata,
      ctx.fastModeBlockedByEnv,
      ctx.isUnrestrictedFirstParty,
      manifestEntry,
    ),
    contextWindowMaxTokens: resolveClaudeContextWindow(row.id),
  });
  const aliases =
    ctx.isUnrestrictedFirstParty && manifestEntry
      ? collectFirstPartyAliases(row.id, manifestEntry.id, manifestEntry.aliases, ctx.dedupedIds)
      : [];

  const definition = buildClaudeModelDefinition({
    id: row.id,
    label: resolveDiscoveredLabel(row),
    description: row.description || manifestEntry?.description || "",
    aliases,
    isDefault: row.isDefault,
    legacy: resolveRowLegacyFlag(row, ctx.hasExplicitOverflow, ctx.maxVersionByFamily),
    capabilities,
    independentUltracode: ctx.independentUltracode,
  });
  return { definition, capabilities };
}

function appendFirstPartyManifestEnrichment(
  definitions: AgentModelDefinition[],
  built: BuiltDiscoveredModel,
  manifestEntry: NonNullable<ReturnType<typeof findClaudeManifestEntry>>,
  ctx: CatalogSynthesisContext,
): void {
  for (const compat of buildClaudeCompatAliasDefinitions(built.definition, manifestEntry.aliases)) {
    if (!ctx.dedupedIds.has(compat.id) && !ctx.emittedIds.has(compat.id)) {
      recordModel(definitions, compat, built.capabilities, ctx);
    }
  }

  const oneMillionSibling = getClaudeManifestOneMillionSibling(manifestEntry.id);
  if (
    !oneMillionSibling ||
    ctx.dedupedIds.has(oneMillionSibling.id) ||
    ctx.emittedIds.has(oneMillionSibling.id)
  ) {
    return;
  }

  const siblingCapabilities: ClaudeModelCapabilities = {
    ...built.capabilities,
    contextWindowMaxTokens: 1_000_000,
  };
  const siblingDefinition = buildClaudeModelDefinition({
    id: oneMillionSibling.id,
    label: oneMillionSibling.label,
    description: oneMillionSibling.description,
    legacy: true,
    capabilities: siblingCapabilities,
    independentUltracode: ctx.independentUltracode,
  });
  recordModel(definitions, siblingDefinition, siblingCapabilities, ctx);
}

function appendBuiltInAliasManifestFallback(
  definitions: AgentModelDefinition[],
  ctx: CatalogSynthesisContext,
): void {
  for (const entry of getClaudeManifestEntries(ctx.claudeCodeVersion)) {
    if (
      ctx.emittedIds.has(entry.id) ||
      ctx.normalizedDiscoveredManifestIds.has(entry.id) ||
      isNewerThanDiscoveredFamily(entry.id, ctx.maxVersionByFamily)
    ) {
      continue;
    }
    const { definition: fallbackDef, capabilities } = buildClaudeManifestModelDefinition(entry, {
      claudeCodeVersion: ctx.claudeCodeVersion,
      isDefault: false,
      forceLegacy: true,
      allowFastMode: !ctx.fastModeBlockedByEnv,
    });
    recordModel(definitions, fallbackDef, capabilities, ctx);
    for (const compat of buildClaudeCompatAliasDefinitions(fallbackDef, entry.aliases)) {
      if (!ctx.emittedIds.has(compat.id)) {
        recordModel(definitions, compat, capabilities, ctx);
      }
    }
  }
}

/**
 * Resolve runtime capabilities (Fast Mode, Ultracode, Thinking Off, fallback thinking,
 * context window) from the active resolved catalog's capability record, falling back to
 * the manifest before first discovery or for models absent from the current catalog.
 */
export function resolveClaudeModelCapabilities(
  modelId: string | null | undefined,
  activeCatalog?: ResolvedClaudeCatalog | null,
): ClaudeModelCapabilities {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) {
    return EMPTY_CAPABILITIES;
  }

  const catalogModel = findCatalogModel(trimmed, activeCatalog?.models);
  if (catalogModel) {
    const capabilities = activeCatalog?.capabilitiesById.get(catalogModel.id);
    if (capabilities) {
      const contextWindowMaxTokens = resolveClaudeContextWindow(
        trimmed,
        capabilities.contextWindowMaxTokens,
      );
      return contextWindowMaxTokens === capabilities.contextWindowMaxTokens
        ? capabilities
        : { ...capabilities, contextWindowMaxTokens };
    }
  }

  const firstPartyEntry = findClaudeManifestEntry(trimmed);
  if (firstPartyEntry) {
    return capabilitiesFromManifestEntry(firstPartyEntry);
  }
  const runtimeEntry = findClaudeManifestEntry(trimmed, { allowProviderPrefix: true });
  return {
    fallbackThinkingOptionId: undefined,
    supportsThinkingDisabled: false,
    supportsFastMode: false,
    supportsUltracode: runtimeEntry?.effortLevels?.includes("xhigh") === true,
    contextWindowMaxTokens: resolveClaudeContextWindow(
      trimmed,
      runtimeEntry?.contextWindowMaxTokens,
    ),
  };
}

/**
 * Resolve a runtime model ID reported by `system/init` against the active discovered catalog
 * first (preserving exact Bedrock, Vertex, gateway, and day-0 IDs), then falling back to
 * manifest runtime normalization.
 */
export function resolveClaudeCatalogRuntimeModelId(
  runtimeModel: string | null | undefined,
  catalogModels: readonly AgentModelDefinition[] | null | undefined,
): string | null {
  const trimmed = typeof runtimeModel === "string" ? runtimeModel.trim() : "";
  if (!trimmed) {
    return null;
  }
  const matched = findCatalogModel(trimmed, catalogModels);
  return matched ? matched.id : normalizeClaudeRuntimeModelId(trimmed);
}

export async function resolveClaudeFallbackCatalog(
  logger: Logger,
  configDir: string,
  claudeCodeVersion?: string,
): Promise<ResolvedClaudeCatalog> {
  const entries = getClaudeManifestEntries(claudeCodeVersion);
  const defaultEntry = entries.reduce<(typeof entries)[number] | undefined>(
    (selected, candidate) =>
      (candidate.defaultPriority ?? 0) > (selected?.defaultPriority ?? 0) ? candidate : selected,
    undefined,
  );
  const models: AgentModelDefinition[] = [];
  const capabilitiesById = new Map<string, ClaudeModelCapabilities>();
  for (const entry of entries) {
    const { definition, capabilities } = buildClaudeManifestModelDefinition(entry, {
      claudeCodeVersion,
      isDefault: entry === defaultEntry,
    });
    models.push(definition);
    capabilitiesById.set(definition.id, capabilities);
    for (const compat of buildClaudeCompatAliasDefinitions(definition, entry.aliases)) {
      models.push(compat);
      capabilitiesById.set(compat.id, capabilities);
    }
  }

  const { models: settingsModels } = await readClaudeSettingsCatalogInfo(logger, configDir);
  for (const model of settingsModels) {
    const existingIndex = models.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex !== -1) {
      const existing = models[existingIndex];
      if (existing?.isSelectable === false) {
        models[existingIndex] = { ...existing, ...model, isSelectable: true };
      }
      continue;
    }
    const manifestModel = models.find((candidate) => candidate.id === model.id);
    const resolved = resolveConfiguredClaudeModel({ ...manifestModel, ...model });
    models.push(resolved);
    const manifestEntry = findClaudeManifestEntry(resolved.id);
    capabilitiesById.set(
      resolved.id,
      manifestEntry
        ? capabilitiesFromManifestEntry(manifestEntry)
        : createClaudeModelCapabilities({
            effortLevels: getClaudeCustomModelEffortLevels(),
            contextWindowMaxTokens: resolveClaudeContextWindow(resolved.id),
          }),
    );
  }

  return { models, capabilitiesById };
}

export async function getClaudeModelsWithSettings(
  logger: Logger,
  configDir: string,
  claudeCodeVersion?: string,
): Promise<AgentModelDefinition[]> {
  return (await resolveClaudeFallbackCatalog(logger, configDir, claudeCodeVersion)).models;
}

export async function readClaudeSettingsCatalogInfo(
  logger: Logger,
  configDir: string,
): Promise<ClaudeSettingsCatalogInfo> {
  const settingsPath = path.join(configDir, "settings.json");

  let parsed: unknown;
  try {
    const rawSettings = await fs.readFile(settingsPath, "utf8");
    parsed = JSON.parse(rawSettings);
  } catch (error) {
    logger.debug({ err: error, settingsPath }, "Failed to read Claude settings models");
    return { models: [], hasCustomBaseUrl: false, hasRestrictedModelPicker: false };
  }

  if (!isRecord(parsed)) {
    logger.debug({ settingsPath }, "Claude settings.json is not an object");
    return { models: [], hasCustomBaseUrl: false, hasRestrictedModelPicker: false };
  }

  const models: AgentModelDefinition[] = [];
  addSettingsModel(models, parsed.model, "model");

  const hasAvailableModels =
    Array.isArray(parsed.availableModels) && parsed.availableModels.length > 0;
  const hasReplacedPicker =
    isRecord(parsed.modelPicker) && parsed.modelPicker.replaceBuiltInOptions === true;
  const hasRestrictedModelPicker =
    hasAvailableModels || parsed.enforceAvailableModels === true || hasReplacedPicker;

  const env = parsed.env;
  if (env === undefined) {
    return { models, hasCustomBaseUrl: false, hasRestrictedModelPicker };
  }
  if (!isRecord(env)) {
    logger.debug({ settingsPath }, "Claude settings.json env is not an object");
    return { models, hasCustomBaseUrl: false, hasRestrictedModelPicker };
  }

  for (const envKey of CLAUDE_SETTINGS_MODEL_ENV_KEYS) {
    addSettingsModel(models, env[envKey], `env.${envKey}`);
  }

  return {
    models,
    hasCustomBaseUrl: isCustomAnthropicBaseUrl(env.ANTHROPIC_BASE_URL),
    hasRestrictedModelPicker,
  };
}

export function isCustomAnthropicBaseUrl(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && !FIRST_PARTY_API_BASE_URL_RE.test(trimmed);
}

function dedupeDiscoveredRows(rows: readonly DiscoveredClaudeModel[]): MergedDiscoveredRow[] {
  const byId = new Map<string, MergedDiscoveredRow>();
  let explicitDefaultId: string | undefined;

  for (const row of rows) {
    const id = (row.resolvedModel ?? row.value).trim();
    if (!id) {
      continue;
    }
    const isDefaultRow = row.value === "default";
    if (isDefaultRow && explicitDefaultId === undefined) {
      explicitDefaultId = id;
    }

    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, { ...row, id, isDefault: isDefaultRow, overflow: row.overflow === true });
      continue;
    }
    mergeDiscoveredRow(existing, row, isDefaultRow);
  }

  const merged = Array.from(byId.values());
  if (explicitDefaultId === undefined && merged.length > 0) {
    merged[0]!.isDefault = true;
  }
  return merged;
}

function mergeDiscoveredRow(
  existing: MergedDiscoveredRow,
  row: DiscoveredClaudeModel,
  isDefaultRow: boolean,
): void {
  if (isDefaultRow) {
    existing.isDefault = true;
  }
  if (row.overflow !== true) {
    existing.overflow = false;
  }
  if (isGenericDisplayName(existing.displayName) && !isGenericDisplayName(row.displayName)) {
    existing.displayName = row.displayName;
    if (row.description) {
      existing.description = row.description;
    }
  } else if (!existing.description && row.description) {
    existing.description = row.description;
  }
  for (const key of DISCOVERED_CAPABILITY_KEYS) {
    if (existing[key] === undefined && row[key] !== undefined) {
      Object.assign(existing, { [key]: row[key] });
    }
  }
}

function rowCarriesCapabilityMetadata(row: DiscoveredClaudeModel): boolean {
  return DISCOVERED_CAPABILITY_KEYS.some((key) => row[key] !== undefined);
}

function isBuiltInAliasOnlyDiscovery(rows: readonly DiscoveredClaudeModel[]): boolean {
  if (rows.length === 0) {
    return false;
  }
  const values = new Set<string>();
  for (const row of rows) {
    if (!STANDARD_BUILT_IN_CLAUDE_ALIASES.has(row.value)) {
      return false;
    }
    values.add(row.value);
  }
  // An unrestricted built-in alias response always advertises the three core families.
  return values.has("opus") && values.has("sonnet") && values.has("haiku");
}

function isGenericDisplayName(displayName: string): boolean {
  const trimmed = displayName.trim();
  return (
    trimmed.length === 0 ||
    GENERIC_DEFAULT_LABEL_RE.test(trimmed) ||
    GENERIC_BARE_FAMILY_LABEL_RE.test(trimmed)
  );
}

function resolveDiscoveredLabel(row: MergedDiscoveredRow): string {
  if (!isGenericDisplayName(row.displayName)) {
    return row.displayName;
  }
  return formatClaudeModelLabelFromId(row.id) ?? (row.displayName || row.id);
}

function computeMaxVersionByFamily(ids: readonly string[]): Map<string, readonly [number, number]> {
  const maxByFamily = new Map<string, readonly [number, number]>();
  for (const id of ids) {
    const parsed = parseClaudeFamilyVersion(id);
    if (!parsed) {
      continue;
    }
    const candidate: readonly [number, number] = [parsed.major, parsed.minor ?? 0];
    const current = maxByFamily.get(parsed.family);
    if (!current || compareFamilyVersion(candidate, current) > 0) {
      maxByFamily.set(parsed.family, candidate);
    }
  }
  return maxByFamily;
}

function compareFamilyVersion(
  left: readonly [number, number],
  right: readonly [number, number],
): number {
  return left[0] !== right[0] ? left[0] - right[0] : left[1] - right[1];
}

function resolveRowLegacyFlag(
  row: MergedDiscoveredRow,
  hasExplicitOverflow: boolean,
  maxVersionByFamily: ReadonlyMap<string, readonly [number, number]>,
): boolean {
  if (row.isDefault) {
    return false;
  }
  if (hasExplicitOverflow) {
    return row.overflow;
  }
  const parsed = parseClaudeFamilyVersion(row.id);
  if (!parsed) {
    return false;
  }
  const maxVersion = maxVersionByFamily.get(parsed.family);
  return (
    maxVersion !== undefined &&
    compareFamilyVersion([parsed.major, parsed.minor ?? 0], maxVersion) < 0
  );
}

function isNewerThanDiscoveredFamily(
  manifestId: string,
  discoveredMaxByFamily: ReadonlyMap<string, readonly [number, number]>,
): boolean {
  const parsed = parseClaudeFamilyVersion(manifestId);
  if (!parsed) {
    return false;
  }
  const discoveredMax = discoveredMaxByFamily.get(parsed.family);
  return (
    discoveredMax !== undefined &&
    compareFamilyVersion([parsed.major, parsed.minor ?? 0], discoveredMax) > 0
  );
}

function resolveRowEffortLevels(
  row: MergedDiscoveredRow,
  hasCapabilityMetadata: boolean,
  manifestEntry: ReturnType<typeof findClaudeManifestEntry>,
): readonly ClaudeEffortLevel[] | undefined {
  if (row.supportedEffortLevels && row.supportedEffortLevels.length > 0) {
    return row.supportedEffortLevels;
  }
  if (row.supportsEffort === false) {
    return undefined;
  }
  if (hasCapabilityMetadata || row.supportsThinkingOff !== undefined) {
    return undefined;
  }
  return manifestEntry?.effortLevels ?? getClaudeCustomModelEffortLevels();
}

function resolveRowSupportsThinkingDisabled(
  row: MergedDiscoveredRow,
  hasCapabilityMetadata: boolean,
  isUnrestrictedFirstParty: boolean,
  manifestEntry: ReturnType<typeof findClaudeManifestEntry>,
): boolean {
  if (row.supportsThinkingOff !== undefined) {
    return row.supportsThinkingOff;
  }
  if (!hasCapabilityMetadata) {
    return isUnrestrictedFirstParty && manifestEntry?.supportsThinkingDisabled === true;
  }
  return false;
}

function resolveRowSupportsFastMode(
  row: MergedDiscoveredRow,
  hasCapabilityMetadata: boolean,
  fastModeBlockedByEnv: boolean,
  isUnrestrictedFirstParty: boolean,
  manifestEntry: ReturnType<typeof findClaudeManifestEntry>,
): boolean {
  if (fastModeBlockedByEnv) {
    return false;
  }
  if (hasCapabilityMetadata) {
    return row.supportsFastMode === true;
  }
  return isUnrestrictedFirstParty && manifestEntry?.supportsFastMode === true;
}

function collectFirstPartyAliases(
  rowId: string,
  manifestId: string,
  manifestAliases: readonly string[] | undefined,
  dedupedIds: ReadonlySet<string>,
): string[] {
  const aliases: string[] = [];
  if (manifestAliases) {
    for (const alias of manifestAliases) {
      if (alias !== rowId && !dedupedIds.has(alias) && !aliases.includes(alias)) {
        aliases.push(alias);
      }
    }
  }
  if (manifestId !== rowId && !dedupedIds.has(manifestId) && !aliases.includes(manifestId)) {
    aliases.push(manifestId);
  }
  return aliases;
}

function findCatalogModel(
  trimmedModelId: string,
  catalogModels: readonly AgentModelDefinition[] | null | undefined,
): AgentModelDefinition | undefined {
  if (!catalogModels || catalogModels.length === 0) {
    return undefined;
  }
  const exact = catalogModels.find((model) => model.id === trimmedModelId);
  if (exact) {
    return exact;
  }
  const byAlias = catalogModels.find((model) => model.aliases?.includes(trimmedModelId));
  if (byAlias) {
    return byAlias;
  }
  const undated = stripDatedFirstPartySuffix(trimmedModelId);
  if (undated) {
    const byUndated = catalogModels.find(
      (model) => model.id === undated || model.aliases?.includes(undated),
    );
    if (byUndated) {
      return byUndated;
    }
  }
  // Only first-party IDs normalize to a manifest ID here so provider-prefixed gateway IDs
  // never steal first-party capabilities from an unrelated catalog entry.
  const normalizedFirstParty = normalizeClaudeManifestModelId(trimmedModelId);
  if (normalizedFirstParty) {
    return catalogModels.find(
      (model) => model.id === normalizedFirstParty || model.aliases?.includes(normalizedFirstParty),
    );
  }
  return undefined;
}

function stripDatedFirstPartySuffix(modelId: string): string | null {
  if (!isStandardFirstPartyClaudeId(modelId)) {
    return null;
  }
  const match = modelId.match(DATED_FIRST_PARTY_SUFFIX_RE);
  return match ? `${match[1]}${match[2] ?? ""}` : null;
}

function addSettingsModel(
  models: AgentModelDefinition[],
  value: unknown,
  settingsKey: string,
): void {
  if (typeof value !== "string") {
    return;
  }
  const id = value.trim();
  if (id.length === 0 || models.some((model) => model.id === id)) {
    return;
  }
  models.push({
    provider: "claude",
    id,
    label: id,
    description: `From Claude settings.json ${settingsKey}`,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a runtime model string (from SDK init message) to a known model ID.
 * Handles the `[1m]` suffix that the SDK appends for 1M context sessions.
 */
export function normalizeClaudeRuntimeModelId(value: string | null | undefined): string | null {
  return normalizeClaudeManifestRuntimeModelId(value);
}

/**
 * Placeholder model values Claude Code writes on frames with no real inference behind them.
 * These are not models and must never be displayed.
 */
const CLAUDE_PLACEHOLDER_MODEL_IDS = new Set(["<synthetic>"]);

/**
 * Resolve a model id observed on a Claude assistant frame, for display.
 *
 * Prefers the manifest-normalized id so equivalent spellings collapse (a dated alias and a
 * gateway prefix are the same model), but falls back to the raw string when the manifest does
 * not know it. The fallback matters: Claude Code is an Anthropic-compatible client, so subagents
 * routinely report models that are not Anthropic's — Z.AI GLM ids via `ANTHROPIC_BASE_URL`
 * (docs/custom-providers.md) among them. Manifest-only resolution would blank the model for
 * exactly those users.
 *
 * A `[1m]` suffix is preserved where it names its own manifest entry. Models such as Fable 5
 * that only have a 1M entry normalize the retired suffixed spelling to the canonical ID.
 *
 * Returns null for placeholders and empty values, meaning "not observed".
 */
export function resolveObservedClaudeModelId(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || CLAUDE_PLACEHOLDER_MODEL_IDS.has(trimmed)) {
    return null;
  }
  return normalizeClaudeManifestRuntimeModelId(trimmed) ?? trimmed;
}
