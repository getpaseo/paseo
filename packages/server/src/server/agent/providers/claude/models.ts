import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { Logger } from "pino";

import type { AgentModelDefinition } from "../../agent-sdk-types.js";
import type { ClaudeDiscoveryResult, DiscoveredClaudeModel } from "./model-discovery.js";
import {
  CLAUDE_DEFAULT_THINKING_OPTION_ID,
  CLAUDE_DISABLED_THINKING_OPTION_ID,
  STANDARD_BUILT_IN_CLAUDE_ALIASES,
  type ClaudeEffortLevel,
  buildClaudeCompatAliasDefinitions,
  buildClaudeManifestModelDefinition,
  buildClaudeThinkingOptions,
  claudeManifestModelSupportsFastMode,
  claudeManifestModelSupportsUltracode,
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
  resolveClaudeDisabledThinkingForModel,
  supportsIndependentClaudeUltracode,
} from "./model-manifest.js";

const CLAUDE_SETTINGS_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
] as const;

const GENERIC_DEFAULT_LABEL_RE = /^default(?:\s*\([^)]*\))?$/i;
const GENERIC_BARE_FAMILY_LABEL_RE = /^(?:claude\s+)?(?:opus|sonnet|haiku|fable|mythos)$/i;
const DATED_FIRST_PARTY_SUFFIX_RE = /^(.+)-\d{8}(\[1m\])?$/i;
const FIRST_PARTY_API_BASE_URL_RE = /^https:\/\/api\.anthropic\.com\/?$/i;
const FAST_MODE_ENV_BLOCKED_REASONS = new Set(["disabled_by_env", "not_first_party"]);

export interface ClaudeModelCapabilities {
  supportsFastMode: boolean;
  supportsUltracode: boolean;
  supportsThinkingDisabled: boolean;
  fallbackThinkingOptionId: string | undefined;
  contextWindowMaxTokens: number | undefined;
}

export interface ClaudeSettingsCatalogInfo {
  models: AgentModelDefinition[];
  hasCustomBaseUrl: boolean;
  hasRestrictedModelPicker: boolean;
}

export interface SynthesizeClaudeCatalogInput {
  discovery: ClaudeDiscoveryResult;
  claudeCodeVersion?: string;
  learnedContextWindows?: ReadonlyMap<string, number>;
  isCustomGatewayEnv?: boolean;
  hasRestrictedSettings?: boolean;
}

interface MergedDiscoveredRow {
  id: string;
  value: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  overflow: boolean;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly ClaudeEffortLevel[];
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
  supportsThinkingOff?: boolean;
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
  return { ...model, thinkingOptions: getClaudeCustomModelThinkingOptions() };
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
  learnedContextWindows?: ReadonlyMap<string, number>,
): number | undefined {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.toLowerCase().endsWith("[1m]")) {
    return 1_000_000;
  }
  const manifestTokens = findClaudeModel(trimmed)?.contextWindowMaxTokens;
  if (manifestTokens !== undefined) {
    return manifestTokens;
  }
  return lookupLearnedContextWindow(trimmed, learnedContextWindows);
}

interface CatalogSynthesisContext {
  claudeCodeVersion: string | undefined;
  learnedContextWindows: ReadonlyMap<string, number> | undefined;
  hasExplicitOverflow: boolean;
  hasCapabilityMetadata: boolean;
  isFirstParty: boolean;
  isUnrestrictedFirstParty: boolean;
  isFiveRowAliasFallback: boolean;
  allowFirstPartyManifestEnrichment: boolean;
  fastModeBlockedByEnv: boolean;
  independentUltracode: boolean;
  maxVersionByFamily: ReadonlyMap<string, readonly [number, number]>;
  dedupedIds: ReadonlySet<string>;
  emittedIds: Set<string>;
  normalizedDiscoveredManifestIds: Set<string>;
}

/**
 * Synthesize the selectable Claude model catalog directly from Claude Code's `initializationResult()`.
 * Returns `null` when discovery yielded no models so the caller falls back to manifest + settings.
 */
export function synthesizeDiscoveredClaudeCatalog(
  input: SynthesizeClaudeCatalogInput,
): AgentModelDefinition[] | null {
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

    const definition = buildDiscoveredModelDefinition(row, manifestEntry, ctx);
    definitions.push(definition);
    ctx.emittedIds.add(definition.id);

    if (ctx.allowFirstPartyManifestEnrichment && manifestEntry) {
      appendFirstPartyManifestEnrichment(definitions, definition, manifestEntry, ctx);
    }
  }

  if (ctx.isFiveRowAliasFallback) {
    appendFiveRowManifestFallback(definitions, ctx);
  }

  return definitions;
}

function createSynthesisContext(
  input: SynthesizeClaudeCatalogInput,
  deduped: readonly MergedDiscoveredRow[],
): CatalogSynthesisContext {
  const { discovery, claudeCodeVersion, learnedContextWindows } = input;
  const hasExplicitOverflow = discovery.models.some((row) => row.overflow === true);
  const hasCapabilityMetadata = discovery.models.some(rowCarriesCapabilityMetadata);
  const isFirstParty = discovery.apiProvider === "firstParty";
  const allStandardFirstPartyIds = deduped.every((row) => isStandardFirstPartyClaudeId(row.id));
  const isUnrestrictedFirstParty =
    isFirstParty &&
    !input.isCustomGatewayEnv &&
    !input.hasRestrictedSettings &&
    allStandardFirstPartyIds;
  const isFiveRowAliasFallback =
    isUnrestrictedFirstParty &&
    !hasExplicitOverflow &&
    isBuiltInAliasOnlyDiscovery(discovery.models);

  return {
    claudeCodeVersion,
    learnedContextWindows,
    hasExplicitOverflow,
    hasCapabilityMetadata,
    isFirstParty,
    isUnrestrictedFirstParty,
    isFiveRowAliasFallback,
    allowFirstPartyManifestEnrichment:
      isUnrestrictedFirstParty && (hasExplicitOverflow || isFiveRowAliasFallback),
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
  };
}

function buildDiscoveredModelDefinition(
  row: MergedDiscoveredRow,
  manifestEntry: ReturnType<typeof findClaudeManifestEntry>,
  ctx: CatalogSynthesisContext,
): AgentModelDefinition {
  const label = resolveDiscoveredLabel(row);
  const description = row.description || manifestEntry?.description || "";
  const isLegacy = resolveRowLegacyFlag(row, ctx.hasExplicitOverflow, ctx.maxVersionByFamily);
  const effortLevels = resolveRowEffortLevels(row, ctx.hasCapabilityMetadata, manifestEntry);
  const supportsThinkingDisabled = resolveRowSupportsThinkingDisabled(
    row,
    ctx.hasCapabilityMetadata,
    ctx.isUnrestrictedFirstParty,
    manifestEntry,
  );
  const supportsFastMode = resolveRowSupportsFastMode(
    row,
    ctx.hasCapabilityMetadata,
    ctx.fastModeBlockedByEnv,
    ctx.isUnrestrictedFirstParty,
    manifestEntry,
  );
  const defaultThinkingOptionId = resolveDefaultThinkingOptionId(effortLevels, manifestEntry);
  const thinkingOptions = defaultThinkingOptionId
    ? buildClaudeThinkingOptions(
        effortLevels,
        supportsThinkingDisabled,
        defaultThinkingOptionId,
        ctx.independentUltracode,
      )
    : undefined;
  const contextWindowMaxTokens = resolveRowContextWindow(
    row.id,
    manifestEntry?.contextWindowMaxTokens,
    ctx.learnedContextWindows,
  );
  const aliases =
    ctx.isUnrestrictedFirstParty && manifestEntry
      ? collectFirstPartyAliases(row.id, manifestEntry.id, manifestEntry.aliases, ctx.dedupedIds)
      : [];

  const definition: AgentModelDefinition = {
    provider: "claude",
    id: row.id,
    label,
    ...(description ? { description } : {}),
    ...(aliases.length > 0 ? { aliases } : {}),
    ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens } : {}),
    ...(thinkingOptions && defaultThinkingOptionId
      ? { thinkingOptions, defaultThinkingOptionId }
      : {}),
    ...(supportsFastMode ? { metadata: { supportsFastMode: true } } : {}),
  };
  if (row.isDefault) {
    definition.isDefault = true;
  } else if (isLegacy) {
    definition.legacy = true;
  }
  return definition;
}

function appendFirstPartyManifestEnrichment(
  definitions: AgentModelDefinition[],
  definition: AgentModelDefinition,
  manifestEntry: NonNullable<ReturnType<typeof findClaudeManifestEntry>>,
  ctx: CatalogSynthesisContext,
): void {
  for (const compat of buildClaudeCompatAliasDefinitions(definition, manifestEntry.aliases)) {
    if (!ctx.dedupedIds.has(compat.id) && !ctx.emittedIds.has(compat.id)) {
      definitions.push(compat);
      ctx.emittedIds.add(compat.id);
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

  definitions.push({
    provider: "claude",
    id: oneMillionSibling.id,
    label: oneMillionSibling.label,
    description: oneMillionSibling.description,
    legacy: true,
    contextWindowMaxTokens: 1_000_000,
    ...(definition.thinkingOptions ? { thinkingOptions: definition.thinkingOptions } : {}),
    ...(definition.defaultThinkingOptionId
      ? { defaultThinkingOptionId: definition.defaultThinkingOptionId }
      : {}),
    ...(definition.metadata ? { metadata: { ...definition.metadata } } : {}),
  });
  ctx.emittedIds.add(oneMillionSibling.id);
}

function appendFiveRowManifestFallback(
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
    const fallbackDef = buildClaudeManifestModelDefinition(entry, {
      claudeCodeVersion: ctx.claudeCodeVersion,
      isDefault: false,
      forceLegacy: true,
      allowFastMode: !ctx.fastModeBlockedByEnv,
    });
    if (fallbackDef.contextWindowMaxTokens === undefined) {
      const learned = lookupLearnedContextWindow(fallbackDef.id, ctx.learnedContextWindows);
      if (learned !== undefined) {
        fallbackDef.contextWindowMaxTokens = learned;
      }
    }
    definitions.push(fallbackDef);
    ctx.emittedIds.add(fallbackDef.id);
    for (const compat of buildClaudeCompatAliasDefinitions(fallbackDef, entry.aliases)) {
      if (!ctx.emittedIds.has(compat.id)) {
        definitions.push(compat);
        ctx.emittedIds.add(compat.id);
      }
    }
  }
}

/**
 * Resolve runtime capabilities (Fast Mode, Ultracode, Thinking Off, fallback thinking,
 * context window) from the active discovered catalog, falling back to the manifest before
 * first discovery or for models absent from the current catalog.
 */
export function resolveClaudeModelCapabilities(
  modelId: string | null | undefined,
  options: {
    catalogModels?: readonly AgentModelDefinition[] | null;
    learnedContextWindows?: ReadonlyMap<string, number>;
  } = {},
): ClaudeModelCapabilities {
  const trimmed = typeof modelId === "string" ? modelId.trim() : "";
  if (!trimmed) {
    return {
      supportsFastMode: false,
      supportsUltracode: false,
      supportsThinkingDisabled: false,
      fallbackThinkingOptionId: undefined,
      contextWindowMaxTokens: undefined,
    };
  }

  const catalogModel = findCatalogModel(trimmed, options.catalogModels);
  if (catalogModel) {
    const manifestWindow = findClaudeManifestEntry(trimmed, {
      allowProviderPrefix: true,
    })?.contextWindowMaxTokens;
    const contextWindowMaxTokens = trimmed.toLowerCase().endsWith("[1m]")
      ? 1_000_000
      : (manifestWindow ??
        lookupLearnedContextWindow(trimmed, options.learnedContextWindows) ??
        lookupLearnedContextWindow(catalogModel.id, options.learnedContextWindows) ??
        catalogModel.contextWindowMaxTokens);
    return {
      supportsFastMode: catalogModel.metadata?.supportsFastMode === true,
      supportsUltracode:
        catalogModel.thinkingOptions?.some((option) => option.id === "xhigh") === true,
      supportsThinkingDisabled:
        catalogModel.thinkingOptions?.some(
          (option) => option.id === CLAUDE_DISABLED_THINKING_OPTION_ID,
        ) === true,
      fallbackThinkingOptionId: catalogModel.defaultThinkingOptionId,
      contextWindowMaxTokens,
    };
  }

  const disabledThinking = resolveClaudeDisabledThinkingForModel(trimmed);
  return {
    supportsFastMode: claudeManifestModelSupportsFastMode(trimmed),
    supportsUltracode: claudeManifestModelSupportsUltracode(trimmed),
    supportsThinkingDisabled: disabledThinking.supported,
    fallbackThinkingOptionId: disabledThinking.fallbackThinkingOptionId,
    contextWindowMaxTokens: getClaudeContextWindowMaxTokens(trimmed, options.learnedContextWindows),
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
  if (matched) {
    return matched.id;
  }
  return normalizeClaudeRuntimeModelId(trimmed);
}

export async function getClaudeModelsWithSettings(
  logger: Logger,
  configDir: string,
  claudeCodeVersion?: string,
  learnedContextWindows?: ReadonlyMap<string, number>,
): Promise<AgentModelDefinition[]> {
  const hardcodedModels = getClaudeManifestModels(claudeCodeVersion);
  const { models: settingsModels } = await readClaudeSettingsCatalogInfo(logger, configDir);
  if (settingsModels.length === 0) {
    return applyLearnedContextWindows(hardcodedModels, learnedContextWindows);
  }

  const models = [...hardcodedModels];

  for (const model of settingsModels) {
    const existingIndex = models.findIndex((candidate) => candidate.id === model.id);
    if (existingIndex !== -1) {
      const existing = models[existingIndex];
      if (existing?.isSelectable === false) {
        models[existingIndex] = { ...existing, ...model, isSelectable: true };
      }
      continue;
    }
    const manifestModel = getClaudeModels(claudeCodeVersion).find(
      (candidate) => candidate.id === model.id,
    );
    models.push(resolveConfiguredClaudeModel({ ...manifestModel, ...model }));
  }

  return applyLearnedContextWindows(models, learnedContextWindows);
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

  const hasCustomBaseUrl = isCustomAnthropicBaseUrl(env.ANTHROPIC_BASE_URL);
  return { models, hasCustomBaseUrl, hasRestrictedModelPicker };
}

export function isCustomAnthropicBaseUrl(value: unknown): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return !FIRST_PARTY_API_BASE_URL_RE.test(trimmed);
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
      byId.set(id, {
        id,
        value: row.value,
        displayName: row.displayName,
        description: row.description,
        isDefault: isDefaultRow,
        overflow: row.overflow === true,
        supportsEffort: row.supportsEffort,
        supportedEffortLevels: row.supportedEffortLevels,
        supportsAdaptiveThinking: row.supportsAdaptiveThinking,
        supportsFastMode: row.supportsFastMode,
        supportsAutoMode: row.supportsAutoMode,
        supportsThinkingOff: row.supportsThinkingOff,
      });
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
  existing.supportsEffort ??= row.supportsEffort;
  existing.supportedEffortLevels ??= row.supportedEffortLevels;
  existing.supportsAdaptiveThinking ??= row.supportsAdaptiveThinking;
  existing.supportsFastMode ??= row.supportsFastMode;
  existing.supportsAutoMode ??= row.supportsAutoMode;
  existing.supportsThinkingOff ??= row.supportsThinkingOff;
}

function rowCarriesCapabilityMetadata(row: DiscoveredClaudeModel): boolean {
  return (
    row.supportsEffort !== undefined ||
    row.supportedEffortLevels !== undefined ||
    row.supportsFastMode !== undefined ||
    row.supportsAdaptiveThinking !== undefined ||
    row.supportsAutoMode !== undefined ||
    row.supportsThinkingOff !== undefined
  );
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
  if (!maxVersion) {
    return false;
  }
  return compareFamilyVersion([parsed.major, parsed.minor ?? 0], maxVersion) < 0;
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
  if (!discoveredMax) {
    return false;
  }
  return compareFamilyVersion([parsed.major, parsed.minor ?? 0], discoveredMax) > 0;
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

function resolveDefaultThinkingOptionId(
  effortLevels: readonly ClaudeEffortLevel[] | undefined,
  manifestEntry: ReturnType<typeof findClaudeManifestEntry>,
): ClaudeEffortLevel | undefined {
  if (!effortLevels || effortLevels.length === 0) {
    return undefined;
  }
  const manifestDefault = manifestEntry?.defaultThinkingOptionId;
  if (manifestDefault && effortLevels.includes(manifestDefault)) {
    return manifestDefault;
  }
  if (effortLevels.includes(CLAUDE_DEFAULT_THINKING_OPTION_ID)) {
    return CLAUDE_DEFAULT_THINKING_OPTION_ID;
  }
  return effortLevels[0];
}

function resolveRowContextWindow(
  id: string,
  manifestContextWindow: number | undefined,
  learnedContextWindows: ReadonlyMap<string, number> | undefined,
): number | undefined {
  if (id.trim().toLowerCase().endsWith("[1m]")) {
    return 1_000_000;
  }
  return manifestContextWindow ?? lookupLearnedContextWindow(id, learnedContextWindows);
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
  if (!match) {
    return null;
  }
  return `${match[1]}${match[2] ?? ""}`;
}

function lookupLearnedContextWindow(
  modelId: string,
  learnedContextWindows: ReadonlyMap<string, number> | undefined,
): number | undefined {
  if (!learnedContextWindows || learnedContextWindows.size === 0) {
    return undefined;
  }
  const exact = learnedContextWindows.get(modelId);
  if (exact !== undefined) {
    return exact;
  }
  const undated = stripDatedFirstPartySuffix(modelId);
  return undated ? learnedContextWindows.get(undated) : undefined;
}

function applyLearnedContextWindows(
  models: AgentModelDefinition[],
  learnedContextWindows: ReadonlyMap<string, number> | undefined,
): AgentModelDefinition[] {
  if (!learnedContextWindows || learnedContextWindows.size === 0) {
    return models;
  }
  return models.map((model) => {
    if (model.contextWindowMaxTokens !== undefined) {
      return model;
    }
    const learned = lookupLearnedContextWindow(model.id, learnedContextWindows);
    return learned !== undefined ? { ...model, contextWindowMaxTokens: learned } : model;
  });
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
