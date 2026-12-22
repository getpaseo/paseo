import type { AgentModelDefinition, AgentSelectOption } from "../../agent-sdk-types.js";

export const CLAUDE_ALL_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type ClaudeEffortLevel = (typeof CLAUDE_ALL_EFFORT_LEVELS)[number];

export interface ClaudeModelManifestEntry {
  id: string;
  aliases?: readonly string[];
  label: string;
  description: string;
  defaultPriority?: number;
  minimumClaudeCodeVersion?: string;
  contextWindowMaxTokens?: number;
  effortLevels?: readonly ClaudeEffortLevel[];
  defaultThinkingOptionId?: ClaudeEffortLevel;
  supportsThinkingDisabled?: boolean;
  supportsFastMode?: boolean;
  /** A previous release. Pickers fold it behind the current models. */
  legacy?: boolean;
}

const CLAUDE_EFFORT_LEVEL_SET: ReadonlySet<string> = new Set(CLAUDE_ALL_EFFORT_LEVELS);

export function isClaudeEffortLevel(value: unknown): value is ClaudeEffortLevel {
  return typeof value === "string" && CLAUDE_EFFORT_LEVEL_SET.has(value);
}

export const CLAUDE_MODEL_FAMILIES = ["mythos", "fable", "opus", "sonnet", "haiku"] as const;

export type ClaudeModelFamily = (typeof CLAUDE_MODEL_FAMILIES)[number];

const CLAUDE_FAMILY_LABELS: Record<ClaudeModelFamily, string> = {
  mythos: "Mythos",
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

const CLAUDE_FAMILY_PATTERN = CLAUDE_MODEL_FAMILIES.join("|");

export const STANDARD_BUILT_IN_CLAUDE_ALIASES: ReadonlySet<string> = new Set([
  "default",
  ...CLAUDE_MODEL_FAMILIES,
]);

const CLAUDE_EFFORT_LEVELS = {
  standard: ["low", "medium", "high", "max"],
  xhigh: ["low", "medium", "high", "xhigh", "max"],
} as const satisfies Record<string, readonly ClaudeEffortLevel[]>;

const CLAUDE_EFFORT_LABELS = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
} as const satisfies Record<ClaudeEffortLevel, string>;

export const CLAUDE_DEFAULT_THINKING_OPTION_ID = "high";

export const CLAUDE_DISABLED_THINKING_OPTION_ID = "off";
export const CLAUDE_ULTRACODE_THINKING_OPTION_ID = "ultracode";

export const CLAUDE_MODEL_MANIFEST = [
  {
    id: "claude-opus-5-6",
    label: "Opus 5.6",
    description: "Opus 5.6 · Latest release",
    defaultPriority: 4,
    minimumClaudeCodeVersion: "2.1.354",
    defaultThinkingOptionId: "medium",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
  },
  {
    id: "claude-opus-5-5",
    legacy: true,
    label: "Opus 5.5",
    description: "Opus 5.5 · Previous release",
    defaultPriority: 3,
    minimumClaudeCodeVersion: "2.1.280",
    defaultThinkingOptionId: "medium",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsFastMode: true,
  },
  {
    id: "claude-opus-5",
    legacy: true,
    label: "Opus 5",
    description: "Opus 5 · Previous release",
    defaultPriority: 2,
    minimumClaudeCodeVersion: "2.1.219",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-fable-5-2",
    label: "Fable 5.2",
    description: "Fable 5.2 · Most powerful model",
    minimumClaudeCodeVersion: "2.1.321",
    defaultThinkingOptionId: "medium",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsFastMode: true,
  },
  {
    id: "claude-fable-5-1",
    legacy: true,
    label: "Fable 5.1",
    description: "Fable 5.1 · Previous release",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
  },
  {
    id: "claude-fable-5",
    legacy: true,
    // COMPAT(claudeFable5OneMillionId): added in v0.3.0, remove after 2027-02-06 once pre-v0.3.0 app preferences are outside support.
    aliases: ["claude-fable-5[1m]"],
    label: "Fable 5",
    description: "Fable 5 · Previous release",
    minimumClaudeCodeVersion: "2.1.169",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
  },
  {
    id: "claude-opus-4-8[1m]",
    legacy: true,
    label: "Opus 4.8 1M",
    description: "Opus 4.8 with 1M context window",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-opus-4-8",
    legacy: true,
    label: "Opus 4.8",
    description: "Opus 4.8 · Previous release",
    defaultPriority: 1,
    contextWindowMaxTokens: 200_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-sonnet-5-6",
    label: "Sonnet 5.6",
    description: "Sonnet 5.6 · Best for everyday tasks",
    minimumClaudeCodeVersion: "2.1.354",
    defaultThinkingOptionId: "medium",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
  },
  {
    id: "claude-sonnet-5-5",
    legacy: true,
    label: "Sonnet 5.5",
    description: "Sonnet 5.5 · Previous release",
    minimumClaudeCodeVersion: "2.1.284",
    defaultThinkingOptionId: "medium",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
  },
  {
    id: "claude-sonnet-5",
    legacy: true,
    label: "Sonnet 5",
    description: "Sonnet 5 · Previous release",
    contextWindowMaxTokens: 200_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
  },
  {
    id: "claude-sonnet-5[1m]",
    legacy: true,
    label: "Sonnet 5 1M",
    description: "Sonnet 5 with 1M context window",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
  },
  {
    id: "claude-opus-4-7[1m]",
    legacy: true,
    label: "Opus 4.7 1M",
    description: "Opus 4.7 with 1M context window",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-opus-4-7",
    legacy: true,
    label: "Opus 4.7",
    description: "Opus 4.7 · Previous release",
    contextWindowMaxTokens: 200_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-opus-4-6[1m]",
    legacy: true,
    label: "Opus 4.6 1M",
    description: "Opus 4.6 with 1M context window",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.standard,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-opus-4-6",
    legacy: true,
    label: "Opus 4.6",
    description: "Opus 4.6 · Most capable for complex work",
    contextWindowMaxTokens: 200_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.standard,
    supportsThinkingDisabled: true,
    supportsFastMode: true,
  },
  {
    id: "claude-sonnet-4-6[1m]",
    legacy: true,
    label: "Sonnet 4.6 1M",
    description: "Sonnet 4.6 with 1M context window",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.standard,
    supportsThinkingDisabled: true,
  },
  {
    id: "claude-sonnet-4-6",
    legacy: true,
    label: "Sonnet 4.6",
    description: "Sonnet 4.6 · Best for everyday tasks",
    contextWindowMaxTokens: 200_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.standard,
    supportsThinkingDisabled: true,
  },
  {
    id: "claude-haiku-5-5",
    label: "Haiku 5.5",
    description: "Haiku 5.5 · Fastest for quick answers",
    minimumClaudeCodeVersion: "2.1.293",
    defaultThinkingOptionId: "medium",
    contextWindowMaxTokens: 1_000_000,
    effortLevels: CLAUDE_EFFORT_LEVELS.xhigh,
  },
  {
    id: "claude-haiku-4-5",
    legacy: true,
    label: "Haiku 4.5",
    description: "Haiku 4.5 · Previous release",
    contextWindowMaxTokens: 200_000,
  },
] as const satisfies readonly ClaudeModelManifestEntry[];

function getDefaultThinkingOptionId(model: ClaudeModelManifestEntry): ClaudeEffortLevel {
  return model.defaultThinkingOptionId ?? CLAUDE_DEFAULT_THINKING_OPTION_ID;
}

export function buildClaudeThinkingOptions(
  effortLevels: readonly ClaudeEffortLevel[] | undefined,
  supportsThinkingDisabled: boolean,
  defaultThinkingOptionId: ClaudeEffortLevel,
  independentUltracode: boolean,
): AgentSelectOption[] | undefined {
  if (!effortLevels || effortLevels.length === 0) {
    return undefined;
  }
  return [
    ...(supportsThinkingDisabled ? [{ id: CLAUDE_DISABLED_THINKING_OPTION_ID, label: "Off" }] : []),
    ...effortLevels.map((id) => ({
      id,
      label: CLAUDE_EFFORT_LABELS[id],
      ...(id === defaultThinkingOptionId ? { isDefault: true } : {}),
      // COMPAT(claudeUltracodeThinkingOption): added in v0.17.0, remove after 2027-05-18.
      ...(independentUltracode && id === "xhigh"
        ? { metadata: { replacesThinkingOptionId: CLAUDE_ULTRACODE_THINKING_OPTION_ID } }
        : {}),
    })),
    ...(!independentUltracode && effortLevels.includes("xhigh")
      ? [{ id: CLAUDE_ULTRACODE_THINKING_OPTION_ID, label: "Ultra Code" }]
      : []),
  ];
}

export function getClaudeManifestEntries(
  claudeCodeVersion?: string,
): readonly ClaudeModelManifestEntry[] {
  return CLAUDE_MODEL_MANIFEST.filter((model) =>
    isModelAvailableInClaudeCode(model, claudeCodeVersion),
  );
}

export function findClaudeManifestEntry(
  modelId: string | null | undefined,
  options: { allowProviderPrefix?: boolean } = {},
): ClaudeModelManifestEntry | undefined {
  const normalizedId = options.allowProviderPrefix
    ? normalizeClaudeRuntimeModelId(modelId)
    : normalizeClaudeManifestModelId(modelId);
  if (!normalizedId) {
    return undefined;
  }
  return CLAUDE_MODEL_MANIFEST.find((candidate) => candidate.id === normalizedId);
}

export function getClaudeManifestOneMillionSibling(
  baseModelId: string,
): ClaudeModelManifestEntry | undefined {
  if (baseModelId.endsWith("[1m]")) {
    return undefined;
  }
  const siblingId = `${baseModelId}[1m]`;
  return CLAUDE_MODEL_MANIFEST.find((candidate) => candidate.id === siblingId);
}

/** Single canonical capability record used for both picker encoding and session guards. */
export interface ClaudeModelCapabilities {
  effortLevels?: readonly ClaudeEffortLevel[];
  fallbackThinkingOptionId: ClaudeEffortLevel | undefined;
  supportsThinkingDisabled: boolean;
  supportsFastMode: boolean;
  supportsUltracode: boolean;
  contextWindowMaxTokens: number | undefined;
}

function resolveDefaultThinkingOptionId(
  effortLevels: readonly ClaudeEffortLevel[] | undefined,
  preferred: ClaudeEffortLevel | undefined,
): ClaudeEffortLevel | undefined {
  if (!effortLevels || effortLevels.length === 0) {
    return undefined;
  }
  if (preferred && effortLevels.includes(preferred)) {
    return preferred;
  }
  if (effortLevels.includes(CLAUDE_DEFAULT_THINKING_OPTION_ID)) {
    return CLAUDE_DEFAULT_THINKING_OPTION_ID;
  }
  return effortLevels[0];
}

export function supportsClaudeUltracodeEffort(
  effortLevels?: readonly ClaudeEffortLevel[],
): boolean {
  return effortLevels?.includes("xhigh") === true;
}

export function createClaudeModelCapabilities(input: {
  effortLevels?: readonly ClaudeEffortLevel[];
  defaultThinkingOptionId?: ClaudeEffortLevel;
  supportsThinkingDisabled?: boolean;
  supportsFastMode?: boolean;
  contextWindowMaxTokens?: number;
}): ClaudeModelCapabilities {
  const effortLevels =
    input.effortLevels && input.effortLevels.length > 0 ? input.effortLevels : undefined;
  const fallbackThinkingOptionId = resolveDefaultThinkingOptionId(
    effortLevels,
    input.defaultThinkingOptionId,
  );
  return {
    ...(effortLevels ? { effortLevels } : {}),
    fallbackThinkingOptionId,
    supportsThinkingDisabled: input.supportsThinkingDisabled === true,
    supportsFastMode: input.supportsFastMode === true,
    supportsUltracode: supportsClaudeUltracodeEffort(effortLevels),
    contextWindowMaxTokens: input.contextWindowMaxTokens,
  };
}

export function capabilitiesFromManifestEntry(
  model: ClaudeModelManifestEntry,
  options: { allowFastMode?: boolean } = {},
): ClaudeModelCapabilities {
  return createClaudeModelCapabilities({
    effortLevels: model.effortLevels,
    defaultThinkingOptionId: getDefaultThinkingOptionId(model),
    supportsThinkingDisabled: model.supportsThinkingDisabled === true,
    supportsFastMode: model.supportsFastMode === true && options.allowFastMode !== false,
    contextWindowMaxTokens: model.contextWindowMaxTokens,
  });
}

export interface BuildClaudeModelDefinitionInput {
  id: string;
  label: string;
  description?: string;
  aliases?: readonly string[];
  isDefault?: boolean;
  legacy?: boolean;
  capabilities: ClaudeModelCapabilities;
  independentUltracode: boolean;
}

export interface ResolvedClaudeCatalog {
  models: AgentModelDefinition[];
  capabilitiesById: Map<string, ClaudeModelCapabilities>;
}

export function buildClaudeModelThinkingOptions(
  capabilities: ClaudeModelCapabilities,
  independentUltracode: boolean,
): AgentSelectOption[] | undefined {
  if (!capabilities.fallbackThinkingOptionId || !capabilities.effortLevels) {
    return undefined;
  }
  return buildClaudeThinkingOptions(
    capabilities.effortLevels,
    capabilities.supportsThinkingDisabled,
    capabilities.fallbackThinkingOptionId,
    independentUltracode,
  );
}

/**
 * Single capability encoder for Claude `AgentModelDefinition` rows (discovered, manifest
 * fallback, and derived `[1m]` siblings) so capability fields never drift across builders.
 */
export function buildClaudeModelDefinition(
  input: BuildClaudeModelDefinitionInput,
): AgentModelDefinition {
  const { capabilities } = input;
  const thinkingOptions = buildClaudeModelThinkingOptions(capabilities, input.independentUltracode);
  const definition: AgentModelDefinition = {
    provider: "claude",
    id: input.id,
    label: input.label,
    ...(input.description ? { description: input.description } : {}),
    ...(input.aliases && input.aliases.length > 0 ? { aliases: [...input.aliases] } : {}),
    ...(capabilities.contextWindowMaxTokens !== undefined
      ? { contextWindowMaxTokens: capabilities.contextWindowMaxTokens }
      : {}),
    ...(thinkingOptions && capabilities.fallbackThinkingOptionId
      ? { thinkingOptions, defaultThinkingOptionId: capabilities.fallbackThinkingOptionId }
      : {}),
    ...(capabilities.supportsFastMode ? { metadata: { supportsFastMode: true } } : {}),
  };
  if (input.isDefault) {
    definition.isDefault = true;
  } else if (input.legacy) {
    // An older Claude Code can default to a previous release; the default stays current.
    definition.legacy = true;
  }
  return definition;
}

export function buildClaudeManifestModelDefinition(
  model: ClaudeModelManifestEntry,
  options: {
    claudeCodeVersion?: string;
    isDefault?: boolean;
    forceLegacy?: boolean;
    allowFastMode?: boolean;
  } = {},
): { definition: AgentModelDefinition; capabilities: ClaudeModelCapabilities } {
  const capabilities = capabilitiesFromManifestEntry(model, {
    allowFastMode: options.allowFastMode,
  });
  const definition = buildClaudeModelDefinition({
    id: model.id,
    label: model.label,
    description: model.description,
    aliases: model.aliases,
    isDefault: options.isDefault,
    legacy: options.forceLegacy || model.legacy,
    capabilities,
    independentUltracode: supportsIndependentClaudeUltracode(options.claudeCodeVersion),
  });
  return { definition, capabilities };
}

function buildClaudeCompatAliasDefinitions(
  definition: AgentModelDefinition,
  aliases: readonly string[] | undefined,
): AgentModelDefinition[] {
  if (!aliases || aliases.length === 0) {
    return [];
  }
  // COMPAT(claudeFable5LegacyCatalogEntry): added in v0.3.0, remove after 2027-02-06 once pre-v0.3.0 apps are outside support.
  return aliases.map((alias) => ({
    ...definition,
    id: alias,
    aliases: undefined,
    isDefault: undefined,
    isSelectable: false,
  }));
}

/**
 * Single registration path pairing every picker row (and its optional compatibility aliases)
 * with its canonical `ClaudeModelCapabilities` record.
 */
export function registerClaudeCatalogModel(
  catalog: ResolvedClaudeCatalog,
  definition: AgentModelDefinition,
  capabilities: ClaudeModelCapabilities,
  options: {
    compatAliases?: readonly string[];
    skipCompatIds?: ReadonlySet<string>;
  } = {},
): void {
  catalog.models.push(definition);
  catalog.capabilitiesById.set(definition.id, capabilities);
  for (const compat of buildClaudeCompatAliasDefinitions(definition, options.compatAliases)) {
    if (!options.skipCompatIds?.has(compat.id) && !catalog.capabilitiesById.has(compat.id)) {
      catalog.models.push(compat);
      catalog.capabilitiesById.set(compat.id, capabilities);
    }
  }
}

export function resolveClaudeManifestCatalog(claudeCodeVersion?: string): ResolvedClaudeCatalog {
  const availableModels = getClaudeManifestEntries(claudeCodeVersion);
  const defaultModel = availableModels.reduce<ClaudeModelManifestEntry | undefined>(
    (selected, candidate) =>
      (candidate.defaultPriority ?? 0) > (selected?.defaultPriority ?? 0) ? candidate : selected,
    undefined,
  );

  const catalog: ResolvedClaudeCatalog = { models: [], capabilitiesById: new Map() };
  for (const model of availableModels) {
    const { definition, capabilities } = buildClaudeManifestModelDefinition(model, {
      claudeCodeVersion,
      isDefault: model === defaultModel,
    });
    registerClaudeCatalogModel(catalog, definition, capabilities, { compatAliases: model.aliases });
  }
  return catalog;
}

export function getClaudeManifestModels(claudeCodeVersion?: string): AgentModelDefinition[] {
  return resolveClaudeManifestCatalog(claudeCodeVersion).models;
}

function isModelAvailableInClaudeCode(
  model: ClaudeModelManifestEntry,
  claudeCodeVersion: string | undefined,
): boolean {
  if (!model.minimumClaudeCodeVersion || claudeCodeVersion === undefined) {
    return true;
  }
  return compareVersions(claudeCodeVersion, model.minimumClaudeCodeVersion) >= 0;
}

function compareVersions(left: string, right: string): number {
  const leftParts = parseClaudeCodeVersion(left);
  const rightParts = parseClaudeCodeVersion(right);
  if (!leftParts || !rightParts) {
    return -1;
  }
  for (let index = 0; index < leftParts.length; index += 1) {
    const difference = leftParts[index] - rightParts[index];
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}

export function parseClaudeCodeVersion(value: string): [number, number, number] | null {
  const match =
    value.match(/\b(\d+)\.(\d+)\.(\d+)\s+\(Claude Code\)/i) ??
    value.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function supportsIndependentClaudeUltracode(version: string | undefined): boolean {
  return version === undefined || compareVersions(version, "2.1.284") >= 0;
}

/**
 * The Claude Code version bundled with the Agent SDK release that documents
 * `mcpServersDelivery: "initialize"`. The SDK only guarantees that delivery for
 * the bundled Claude Code or newer: an older binary exits on an unknown flag or
 * has its session ended by the SDK.
 */
export const CLAUDE_MCP_SERVERS_VIA_INITIALIZE_MIN_VERSION = "2.1.326";

/**
 * Allow stdin delivery when a wrapper reports no Claude Code version.
 * Refuse only versions known to predate stdin support.
 */
export function supportsClaudeMcpServersViaInitialize(version: string | undefined): boolean {
  return (
    version === undefined ||
    compareVersions(version, CLAUDE_MCP_SERVERS_VIA_INITIALIZE_MIN_VERSION) >= 0
  );
}

export function isClaudeManifestModelId(modelId: string): boolean {
  return CLAUDE_MODEL_MANIFEST.some((model) => model.id === modelId);
}

/**
 * Normalize first-party Claude model IDs for manifest capability checks. Provider-prefixed
 * runtime IDs intentionally use normalizeClaudeRuntimeModelId instead.
 */
export function normalizeClaudeManifestModelId(value: string | null | undefined): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    return null;
  }

  if (isClaudeManifestModelId(trimmed)) {
    return trimmed;
  }

  const singleSegmentMatch = trimmed.match(CLAUDE_SINGLE_SEGMENT_ID_RE);
  if (singleSegmentMatch) {
    return normalizeSingleSegmentClaudeModelId(
      singleSegmentMatch[1],
      singleSegmentMatch[2],
      trimmed.toLowerCase().includes("[1m]"),
    );
  }

  const runtimeMatch = trimmed.match(CLAUDE_MAJOR_MINOR_ID_RE);
  if (!runtimeMatch) {
    return null;
  }

  return normalizeMajorMinorClaudeModelId(
    runtimeMatch[1],
    runtimeMatch[2],
    runtimeMatch[3],
    trimmed.toLowerCase().includes("[1m]"),
  );
}

/**
 * Normalize a Claude Code runtime/config model string to a known manifest ID.
 * Runtime metadata may include provider prefixes such as Bedrock model IDs; feature
 * gates should use normalizeClaudeManifestModelId instead.
 */
export function normalizeClaudeRuntimeModelId(value: string | null | undefined): string | null {
  const normalizedManifestModelId = normalizeClaudeManifestModelId(value);
  if (normalizedManifestModelId) {
    return normalizedManifestModelId;
  }

  if (typeof value !== "string") {
    return null;
  }

  // Keep the numeric suffix intact so the manifest decides whether it dates a release.
  const runtimeId = value.match(CLAUDE_EMBEDDED_RUNTIME_ID_RE)?.[0];
  if (!runtimeId) {
    return null;
  }

  return normalizeClaudeManifestModelId(
    value.toLowerCase().includes("[1m]") ? runtimeId + "[1m]" : runtimeId,
  );
}

/** Whether the manifest knows the model, including behind a provider prefix. */
export function isListedClaudeModel(modelId: string | null | undefined): boolean {
  return findClaudeManifestEntry(modelId, { allowProviderPrefix: true }) !== undefined;
}

/**
 * Effort levels and Thinking Off for a model ID without an exact manifest entry. A model the
 * manifest does not know at all gets everything; Claude Code rejects what it cannot run.
 */
export function getClaudeCustomModelThinking(modelId: string | null | undefined): {
  effortLevels: readonly ClaudeEffortLevel[];
  supportsThinkingDisabled: boolean;
} {
  const runtimeEntry = findClaudeManifestEntry(modelId, { allowProviderPrefix: true });
  if (!runtimeEntry) {
    return { effortLevels: CLAUDE_ALL_EFFORT_LEVELS, supportsThinkingDisabled: true };
  }
  return {
    effortLevels: supportsClaudeUltracodeEffort(runtimeEntry.effortLevels)
      ? CLAUDE_EFFORT_LEVELS.xhigh
      : CLAUDE_EFFORT_LEVELS.standard,
    supportsThinkingDisabled: false,
  };
}

const CLAUDE_SINGLE_SEGMENT_ID_RE = new RegExp(
  `^(?:claude[-_ ])?(${CLAUDE_FAMILY_PATTERN})[-_ ]+(\\d+)(?:\\[1m\\])?(?:[-_ ]+\\d{8})?(?:\\[1m\\])?$`,
  "i",
);

const CLAUDE_MAJOR_MINOR_ID_RE = new RegExp(
  `^(?:claude[-_ ])?(${CLAUDE_FAMILY_PATTERN})[-_ ]+(\\d+)[-.](\\d+)(?:\\[1m\\])?(?:[-_ ]+\\d{8})?(?:\\[1m\\])?$`,
  "i",
);

const CLAUDE_EMBEDDED_RUNTIME_ID_RE = new RegExp(
  `claude[-_ ](?:${CLAUDE_FAMILY_PATTERN})[-_ ]+\\d+(?:[-.]\\d+)?`,
  "i",
);

const CLAUDE_FAMILY_VERSION_RE = new RegExp(
  `(?:^|[./:])claude[-_ ](${CLAUDE_FAMILY_PATTERN})[-_ ](\\d+)(?:[-.](\\d{1,2})(?=$|[-_ @[]|v\\d))?(?:(?:[-_ ]|@)\\d{8})?(?:[-_ ]v\\d+(?::\\d+)?)?(?:\\[1m\\])?$`,
  "i",
);

const STANDARD_FIRST_PARTY_CLAUDE_ID_RE = new RegExp(
  `^claude-(?:${CLAUDE_FAMILY_PATTERN})-\\d+(?:-\\d{1,2})?(?:-\\d{8})?(?:\\[1m\\])?$`,
);

export interface ParsedClaudeFamilyVersion {
  family: ClaudeModelFamily;
  major: number;
  minor: number | null;
  hasOneMillionSuffix: boolean;
}

export function parseClaudeFamilyVersion(id: string): ParsedClaudeFamilyVersion | null {
  const trimmed = id.trim();
  if (!trimmed) {
    return null;
  }
  const match = trimmed.match(CLAUDE_FAMILY_VERSION_RE);
  if (!match) {
    return null;
  }
  return {
    family: match[1].toLowerCase() as ClaudeModelFamily,
    major: Number(match[2]),
    minor: match[3] !== undefined ? Number(match[3]) : null,
    hasOneMillionSuffix: trimmed.toLowerCase().endsWith("[1m]"),
  };
}

export function formatClaudeModelLabelFromId(id: string): string | null {
  const parsed = parseClaudeFamilyVersion(id);
  if (!parsed) {
    return null;
  }
  const familyLabel = CLAUDE_FAMILY_LABELS[parsed.family];
  if (!familyLabel) {
    return null;
  }
  const version = parsed.minor !== null ? `${parsed.major}.${parsed.minor}` : `${parsed.major}`;
  return parsed.hasOneMillionSuffix ? `${familyLabel} ${version} 1M` : `${familyLabel} ${version}`;
}

export function isStandardFirstPartyClaudeId(id: string): boolean {
  return STANDARD_FIRST_PARTY_CLAUDE_ID_RE.test(id.trim());
}

function normalizeSingleSegmentClaudeModelId(
  familyValue: string,
  major: string,
  hasOneMillionContext: boolean,
): string | null {
  const family = familyValue.toLowerCase();
  const suffix = hasOneMillionContext ? "[1m]" : "";
  const candidates = [`claude-${family}-${major}${suffix}`, `claude-${family}-${major}`];
  for (const candidate of candidates) {
    if (isClaudeManifestModelId(candidate)) {
      return candidate;
    }
  }
  return null;
}

function normalizeMajorMinorClaudeModelId(
  familyValue: string,
  major: string,
  minor: string,
  hasOneMillionContext: boolean,
): string | null {
  const family = familyValue.toLowerCase();
  const suffix = hasOneMillionContext ? "[1m]" : "";
  const candidates = [
    `claude-${family}-${major}-${minor}${suffix}`,
    `claude-${family}-${major}-${minor}`,
  ];
  for (const candidate of candidates) {
    if (isClaudeManifestModelId(candidate)) {
      return candidate;
    }
  }
  return null;
}
