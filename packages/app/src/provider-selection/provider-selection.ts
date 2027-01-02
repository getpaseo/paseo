import type {
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
  ProviderSnapshotEntry,
} from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import type { DraftCommandTarget } from "@/agent-commands";
import { i18n } from "@/i18n/i18next";
import { type MatchScore, tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import { filterSelectableModels } from "./model-catalog";

export interface ProviderSelectionModelRow {
  /**
   * Row identity — `provider:modelId`. Used as the React key and as the row's
   * stable handle across list rebuilds. The name is historical; it has nothing
   * to do with the removed favourites feature.
   */
  favoriteKey: string;
  provider: string;
  providerLabel: string;
  modelId: string;
  modelLabel: string;
  description?: string;
  isDefault?: boolean;
  /** A previous release, folded behind the current models. */
  legacy?: boolean;
}

function buildModelRowKey(provider: string, modelId: string): string {
  return `${provider}:${modelId}`;
}

export type ProviderModelSelection =
  | { kind: "models"; rows: ProviderSelectionModelRow[] }
  | { kind: "loading" }
  | { kind: "error"; message: string };

export interface ProviderSelectorProvider {
  id: string;
  label: string;
  modelSelection: ProviderModelSelection;
  /** User-picked model IDs, in display order. Absent means the user picked none. */
  shownModels?: readonly string[];
}

export interface ProviderSelectionState {
  provider: AgentProvider | null;
  modelId: string;
  modeId: string;
  thinkingOptionId: string;
  availableModels: AgentModelDefinition[];
  modeOptions: AgentMode[];
}

export type SubmissionReadinessBlocker =
  | "initial_prompt_required"
  | "host_disconnected"
  | "no_providers"
  | "select_model"
  | "model_defaults_loading"
  | "no_model_available"
  | "workspace_directory_not_found";

export type ProviderSelectionReadiness =
  | { ok: true }
  | { ok: false; code: SubmissionReadinessBlocker; reason: string };

function buildModelRows(
  provider: string,
  providerLabel: string,
  models: AgentModelDefinition[],
): ProviderSelectionModelRow[] {
  return models.map((model) => ({
    favoriteKey: buildModelRowKey(provider, model.id),
    provider,
    providerLabel,
    modelId: model.id,
    modelLabel: model.label,
    description: model.description ?? model.id,
    isDefault: model.isDefault,
    ...(model.legacy ? { legacy: true } : {}),
  }));
}

function buildSyntheticDefaultRow(
  provider: string,
  providerLabel: string,
): ProviderSelectionModelRow {
  return {
    favoriteKey: buildModelRowKey(provider, ""),
    provider,
    providerLabel,
    modelId: "",
    modelLabel: i18n.t("providerSelection.defaultModel"),
    description: undefined,
    isDefault: true,
  };
}

function buildModelSelection(
  provider: string,
  providerLabel: string,
  models: AgentModelDefinition[] | null,
): ProviderModelSelection {
  if (models === null) {
    return { kind: "loading" };
  }
  const selectableModels = filterSelectableModels(models) ?? [];
  if (selectableModels.length === 0) {
    return { kind: "models", rows: [buildSyntheticDefaultRow(provider, providerLabel)] };
  }
  return { kind: "models", rows: buildModelRows(provider, providerLabel, selectableModels) };
}

function buildEntryModelSelection(
  entry: ProviderSnapshotEntry,
  label: string,
  isConnected: boolean,
): ProviderModelSelection {
  if ((entry.models?.length ?? 0) > 0) {
    return buildModelSelection(entry.provider, label, entry.models ?? null);
  }
  if (entry.status === "ready") {
    return buildModelSelection(entry.provider, label, entry.models ?? null);
  }
  if (entry.status === "loading") {
    return isConnected
      ? { kind: "loading" }
      : { kind: "error", message: i18n.t("providerSelection.readiness.hostDisconnected") };
  }
  return {
    kind: "error",
    message:
      entry.error ??
      (entry.status === "unavailable"
        ? i18n.t("providerSelection.unavailable")
        : i18n.t("providerSelection.unknownError")),
  };
}

export function buildProviderSelectorProviders(input: {
  providerDefinitions: AgentProviderDefinition[];
  modelsByProvider: Map<string, AgentModelDefinition[]>;
}): ProviderSelectorProvider[] {
  return input.providerDefinitions.map((definition) => ({
    id: definition.id,
    label: definition.label,
    modelSelection: buildModelSelection(
      definition.id,
      definition.label,
      input.modelsByProvider.has(definition.id)
        ? (input.modelsByProvider.get(definition.id) ?? [])
        : null,
    ),
  }));
}

/** One provider in a selector, whatever its state. */
export function buildSelectorProvider(
  entry: ProviderSnapshotEntry,
  isConnected = true,
): ProviderSelectorProvider {
  const label = entry.label ?? entry.provider;
  return {
    id: entry.provider,
    label,
    modelSelection: buildEntryModelSelection(entry, label, isConnected),
    ...(entry.shownModels ? { shownModels: entry.shownModels } : {}),
  };
}

/**
 * The providers a user can pick a model from: enabled, and installed or still being probed. The
 * provider of the picker's current choice stays whatever its state, so the selector still names
 * it. Every picker says what that choice is, or `null` for none, so none can forget it.
 */
export function buildSelectableProviderSelectorProviders(
  entries: ProviderSnapshotEntry[] | undefined,
  options: { isConnected?: boolean; selectedProvider: string | null },
): ProviderSelectorProvider[] {
  const { isConnected = true, selectedProvider } = options;
  return (entries ?? [])
    .filter(
      (entry) =>
        entry.provider === selectedProvider || (entry.enabled && entry.status !== "unavailable"),
    )
    .map((entry) => buildSelectorProvider(entry, isConnected));
}

export function getProviderModelRows(
  provider: ProviderSelectorProvider,
): ProviderSelectionModelRow[] {
  return provider.modelSelection.kind === "models" ? provider.modelSelection.rows : [];
}

export function getAllProviderModelRows(
  providers: ProviderSelectorProvider[],
): ProviderSelectionModelRow[] {
  return providers.flatMap(getProviderModelRows);
}

export function resolveSelectedModelLabel(input: {
  providers: ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  isLoading: boolean;
}): string {
  const selectedProvider = input.selectedProvider.trim();
  const selectedModel = input.selectedModel.trim();
  if (!selectedProvider) {
    return input.isLoading
      ? i18n.t("providerSelection.loading")
      : i18n.t("providerSelection.selectModel");
  }

  const provider = input.providers.find((entry) => entry.id === selectedProvider);
  if (!provider) {
    if (selectedModel) {
      return selectedModel;
    }
    return input.isLoading
      ? i18n.t("providerSelection.loading")
      : i18n.t("providerSelection.selectModel");
  }
  if (provider.modelSelection.kind === "loading") {
    if (selectedModel) {
      return selectedModel;
    }
    return i18n.t("providerSelection.loading");
  }
  if (provider.modelSelection.kind === "error") {
    return i18n.t("providerSelection.error");
  }
  if (provider.modelSelection.kind !== "models") {
    return i18n.t("providerSelection.selectModel");
  }

  const model = provider.modelSelection.rows.find((entry) => entry.modelId === selectedModel);
  if (!model && selectedModel) {
    return selectedModel;
  }
  const defaultModel = provider.modelSelection.rows.find((row) => row.isDefault);
  return (
    model?.modelLabel ??
    defaultModel?.modelLabel ??
    provider.modelSelection.rows[0]?.modelLabel ??
    i18n.t("providerSelection.selectModel")
  );
}

/**
 * Resolves the selected model label from the active provider snapshot entry alone, without
 * building selector rows for every other enabled provider.
 */
export function resolveSingleProviderSelectedModelLabel(input: {
  entry: ProviderSnapshotEntry | null | undefined;
  selectedProvider: string;
  selectedModel: string;
  isLoading: boolean;
  isConnected?: boolean;
}): string {
  const providers = input.entry ? [buildSelectorProvider(input.entry, input.isConnected)] : [];
  return resolveSelectedModelLabel({
    providers,
    selectedProvider: input.selectedProvider,
    selectedModel: input.selectedModel,
    isLoading: input.isLoading,
  });
}

export function buildSelectedTriggerLabel(modelLabel: string): string {
  return modelLabel;
}

/**
 * Cross-provider result rows need the provider named up front: the same model
 * label ships on several providers at once.
 */
export function buildProviderQualifiedDescription(row: ProviderSelectionModelRow): string {
  return row.description ? `${row.providerLabel} · ${row.description}` : row.providerLabel;
}

const TIER_EXACT = 0;
const TIER_WHOLE_WORD = 1;
const TIER_PREFIX = 2;
const TIER_WORD_START = 3;
const TIER_SUBSTRING = 4;
const TIER_SUBSEQUENCE = 5;
const UNICODE_WHITESPACE = /\s/u;

interface PreparedModelEntry {
  row: ProviderSelectionModelRow;
  f0: string;
  f1: string;
  f2: string;
  f3: string;
}

const MAX_CACHED_QUERY_RESULTS = 32;

interface ModelSearchCache {
  length: number;
  entries: PreparedModelEntry[];
  lastKey: string;
  lastMatches: PreparedModelEntry[];
  resultsByKey: Map<string, ProviderSelectionModelRow[]>;
}

interface ScoredModelRow {
  row: ProviderSelectionModelRow;
  tier: number;
  offset: number;
  spread: number;
}

const modelSearchCacheByRows = new WeakMap<
  readonly ProviderSelectionModelRow[],
  ModelSearchCache
>();

function getModelSearchCache(
  rows: readonly ProviderSelectionModelRow[],
): ModelSearchCache | undefined {
  const cached = modelSearchCacheByRows.get(rows);
  return cached && cached.length === rows.length ? cached : undefined;
}

function rememberCachedResult<T>(map: Map<string, T[]>, key: string, value: T[]): void {
  if (map.size >= MAX_CACHED_QUERY_RESULTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function isWordBoundaryCode(code: number): boolean {
  return !((code >= 97 && code <= 122) || (code >= 48 && code <= 57));
}

function isWhitespaceAt(text: string, index: number, code: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return UNICODE_WHITESPACE.test(text[index]);
}

// Reusable scratch slots to avoid per-field and per-token MatchScore allocations.
let matchTier = 0;
let matchOffset = 0;
let matchSpread = 0;

/** Reusable scratch score populated by `scorePreparedTwoFields` when it returns true. */
export const preparedSearchScore = { tier: 0, offset: 0, spread: 0 };

function scoreSubstringInField(token: string, text: string, firstFound: number): boolean {
  const textLen = text.length;
  const tokenLen = token.length;
  const maxPos = textLen - tokenLen;
  let found = firstFound;
  let bestTier = TIER_SUBSEQUENCE;
  let bestOffset = -1;
  while (found !== -1) {
    const startsAtBoundary = found === 0 || isWordBoundaryCode(text.charCodeAt(found - 1));
    const endPos = found + tokenLen;
    if (startsAtBoundary && (endPos === textLen || isWordBoundaryCode(text.charCodeAt(endPos)))) {
      matchTier = TIER_WHOLE_WORD;
      matchOffset = found;
      matchSpread = tokenLen;
      return true;
    }
    let tier = TIER_SUBSTRING;
    if (found === 0) tier = TIER_PREFIX;
    else if (startsAtBoundary) tier = TIER_WORD_START;
    if (tier < bestTier) {
      bestTier = tier;
      bestOffset = found;
    }
    if (found >= maxPos) break;
    found = text.indexOf(token, found + 1);
  }
  matchTier = bestTier;
  matchOffset = bestOffset;
  matchSpread = tokenLen;
  return true;
}

function scoreSubsequenceInField(
  token: string,
  firstChar: string,
  lastChar: string,
  text: string,
): boolean {
  const tokenLen = token.length;
  if (tokenLen <= 1) return false;
  let start = text.indexOf(firstChar, 0);
  if (start === -1) return false;
  const end = text.lastIndexOf(lastChar);
  const latestStart = end - tokenLen + 1;
  if (start > latestStart) return false;

  while (start !== -1 && start <= latestStart) {
    let queryIndex = 1;
    let index = start + 1;
    let targetCode = token.charCodeAt(1);
    while (queryIndex < tokenLen && index <= end) {
      const code = text.charCodeAt(index);
      index += 1;
      if (isWhitespaceAt(text, index - 1, code)) break;
      if (code === targetCode) {
        queryIndex += 1;
        if (queryIndex < tokenLen) targetCode = token.charCodeAt(queryIndex);
      }
    }
    if (queryIndex === tokenLen) {
      matchTier = TIER_SUBSEQUENCE;
      matchOffset = start;
      matchSpread = index - start;
      return true;
    }
    start = text.indexOf(firstChar, index);
  }
  return false;
}

function scoreTokenInField(
  token: string,
  firstChar: string,
  lastChar: string,
  text: string,
): boolean {
  const textLen = text.length;
  const tokenLen = token.length;
  if (textLen < tokenLen) return false;
  if (textLen === tokenLen) {
    if (text === token) {
      matchTier = TIER_EXACT;
      matchOffset = 0;
      matchSpread = tokenLen;
      return true;
    }
    return false;
  }

  const found = text.indexOf(token, 0);
  if (found !== -1) {
    return scoreSubstringInField(token, text, found);
  }
  return scoreSubsequenceInField(token, firstChar, lastChar, text);
}

function isBetterCandidateScore(
  matched: boolean,
  bestTier: number,
  bestOffset: number,
  bestSpread: number,
): boolean {
  if (!matched || matchTier === TIER_EXACT || matchTier < bestTier) return true;
  if (matchTier > bestTier) return false;
  if (matchOffset !== bestOffset) return matchOffset < bestOffset;
  return matchSpread < bestSpread;
}

function bestTokenScoreInModelFields(
  token: string,
  firstChar: string,
  lastChar: string,
  f0: string,
  f1: string,
  f2: string,
  f3: string,
): boolean {
  let bestTier = 7;
  let bestOffset = 0;
  let bestSpread = 0;
  let matched = false;

  if (scoreTokenInField(token, firstChar, lastChar, f0)) {
    bestTier = matchTier;
    bestOffset = matchOffset;
    bestSpread = matchSpread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    scoreTokenInField(token, firstChar, lastChar, f1) &&
    isBetterCandidateScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = matchTier;
    bestOffset = matchOffset;
    bestSpread = matchSpread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    scoreTokenInField(token, firstChar, lastChar, f2) &&
    isBetterCandidateScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = matchTier;
    bestOffset = matchOffset;
    bestSpread = matchSpread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    f3.length > 0 &&
    scoreTokenInField(token, firstChar, lastChar, f3) &&
    isBetterCandidateScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = matchTier;
    bestOffset = matchOffset;
    bestSpread = matchSpread;
    matched = true;
  }

  if (!matched) return false;
  matchTier = bestTier;
  matchOffset = bestOffset;
  matchSpread = bestSpread;
  return true;
}

function scoreModelFields(
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
  f0: string,
  f1: string,
  f2: string,
  f3: string,
): boolean {
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;

  for (let t = 0; t < tokenCount; t += 1) {
    if (!bestTokenScoreInModelFields(tokens[t], firstChars[t], lastChars[t], f0, f1, f2, f3)) {
      return false;
    }
    totalTier += matchTier;
    totalOffset += matchOffset;
    totalSpread += matchSpread;
  }

  matchTier = totalTier;
  matchOffset = totalOffset;
  matchSpread = totalSpread;
  return true;
}

/**
 * Score two pre-lowercased fields against pre-tokenized query tokens.
 * On match, writes the accumulated score into `preparedSearchScore` and returns true.
 */
export function scorePreparedTwoFields(
  tokens: readonly string[],
  firstChars: readonly string[],
  lastChars: readonly string[],
  f0: string,
  f1: string,
): boolean {
  let totalTier = TIER_EXACT;
  let totalOffset = 0;
  let totalSpread = 0;
  const tokenCount = tokens.length;

  for (let t = 0; t < tokenCount; t += 1) {
    const token = tokens[t];
    const firstChar = firstChars[t];
    const lastChar = lastChars[t];
    let bestTier = 7;
    let bestOffset = 0;
    let bestSpread = 0;
    let matched = false;

    if (scoreTokenInField(token, firstChar, lastChar, f0)) {
      bestTier = matchTier;
      bestOffset = matchOffset;
      bestSpread = matchSpread;
      matched = true;
    }

    if (
      bestTier !== TIER_EXACT &&
      scoreTokenInField(token, firstChar, lastChar, f1) &&
      isBetterCandidateScore(matched, bestTier, bestOffset, bestSpread)
    ) {
      bestTier = matchTier;
      bestOffset = matchOffset;
      bestSpread = matchSpread;
      matched = true;
    }

    if (!matched) return false;
    totalTier += bestTier;
    totalOffset += bestOffset;
    totalSpread += bestSpread;
  }

  preparedSearchScore.tier = totalTier;
  preparedSearchScore.offset = totalOffset;
  preparedSearchScore.spread = totalSpread;
  return true;
}

const defaultCollator = typeof Intl !== "undefined" ? new Intl.Collator() : null;

/** Fast locale comparison matching `a.localeCompare(b)` without per-call Collator lookup. */
export function compareLocaleStrings(a: string, b: string): number {
  if (a === b) return 0;
  return defaultCollator ? defaultCollator.compare(a, b) : a.localeCompare(b);
}

function compareScoredModelRows(a: ScoredModelRow, b: ScoredModelRow): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.spread !== b.spread) return a.spread - b.spread;
  return compareLocaleStrings(a.row.modelLabel, b.row.modelLabel);
}

function buildTokenBoundaryChars(tokens: readonly string[]): {
  firstChars: string[];
  lastChars: string[];
} {
  const firstChars: string[] = [];
  const lastChars: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    firstChars.push(token[0]);
    lastChars.push(token[token.length - 1]);
  }
  return { firstChars, lastChars };
}

function finalizeRankedModelRows(scored: ScoredModelRow[]): ProviderSelectionModelRow[] {
  if (scored.length === 0) return [];
  if (scored.length === 1) return [scored[0].row];
  scored.sort(compareScoredModelRows);
  const ranked: ProviderSelectionModelRow[] = [];
  for (let i = 0; i < scored.length; i += 1) {
    ranked.push(scored[i].row);
  }
  return ranked;
}

export function matchesModelSearch(
  row: ProviderSelectionModelRow,
  normalizedQuery: string,
): boolean {
  return scoreModelRow(row, normalizedQuery) !== null;
}

export function scoreModelRow(
  row: ProviderSelectionModelRow,
  normalizedQuery: string,
): MatchScore | null {
  const tokens = tokenizeQuery(normalizedQuery);
  if (tokens.length === 0) {
    return { tier: TIER_EXACT, offset: 0, spread: 0 };
  }
  const { firstChars, lastChars } = buildTokenBoundaryChars(tokens);
  const f0 = row.modelLabel.toLowerCase();
  const f1 = row.modelId.toLowerCase();
  const f2 = row.providerLabel.toLowerCase();
  const f3 =
    row.description && row.description !== row.modelId ? row.description.toLowerCase() : "";
  if (!scoreModelFields(tokens, firstChars, lastChars, f0, f1, f2, f3)) {
    return null;
  }
  return { tier: matchTier, offset: matchOffset, spread: matchSpread };
}

export function filterAndRankModelRows(
  rows: ProviderSelectionModelRow[],
  normalizedQuery: string,
): ProviderSelectionModelRow[] {
  if (!normalizedQuery) return rows;
  if (rows.length === 0) return [];
  const tokens = tokenizeQuery(normalizedQuery);
  if (tokens.length === 0) {
    return [...rows].sort((a, b) => compareLocaleStrings(a.modelLabel, b.modelLabel));
  }

  const key = tokens.length === 1 ? tokens[0] : tokens.join(" ");
  const existing = getModelSearchCache(rows);
  const cachedRanked = existing?.resultsByKey.get(key);
  if (cachedRanked) return cachedRanked;

  const { firstChars, lastChars } = buildTokenBoundaryChars(tokens);
  const scored: ScoredModelRow[] = [];
  const matches: PreparedModelEntry[] = [];
  let entries: PreparedModelEntry[];

  if (existing) {
    entries = existing.entries;
    const source =
      existing.lastKey.length > 0 && key.startsWith(existing.lastKey)
        ? existing.lastMatches
        : entries;
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      if (scoreModelFields(tokens, firstChars, lastChars, entry.f0, entry.f1, entry.f2, entry.f3)) {
        scored.push({
          row: entry.row,
          tier: matchTier,
          offset: matchOffset,
          spread: matchSpread,
        });
        matches.push(entry);
      }
    }
  } else {
    entries = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const f0 = row.modelLabel.toLowerCase();
      const f1 = row.modelId.toLowerCase();
      const f2 = row.providerLabel.toLowerCase();
      const f3 =
        row.description && row.description !== row.modelId ? row.description.toLowerCase() : "";
      const entry: PreparedModelEntry = { row, f0, f1, f2, f3 };
      entries.push(entry);
      if (scoreModelFields(tokens, firstChars, lastChars, f0, f1, f2, f3)) {
        scored.push({
          row,
          tier: matchTier,
          offset: matchOffset,
          spread: matchSpread,
        });
        matches.push(entry);
      }
    }
  }

  const ranked = finalizeRankedModelRows(scored);

  if (existing) {
    existing.lastKey = key;
    existing.lastMatches = matches;
    rememberCachedResult(existing.resultsByKey, key, ranked);
  } else {
    const resultsByKey = new Map<string, ProviderSelectionModelRow[]>();
    resultsByKey.set(key, ranked);
    modelSearchCacheByRows.set(rows, {
      length: rows.length,
      entries,
      lastKey: key,
      lastMatches: matches,
      resultsByKey,
    });
  }

  return ranked;
}

export function resolveEffectiveComposerModelId(selection: ProviderSelectionState): string {
  const selectedModelId = selection.modelId.trim();
  if (selectedModelId) {
    return selectedModelId;
  }
  return (
    selection.availableModels.find((model) => model.isDefault)?.id ??
    selection.availableModels[0]?.id ??
    ""
  );
}

// The mode picker shows the first offered mode when the selected one isn't
// offered (e.g. a remembered mode the provider no longer advertises), so the
// submitted mode must match that display. A provider with no modes gets none.
// While the provider is still loading its modes aren't known yet, so the
// selected mode is kept.
export function resolveEffectiveComposerModeId(
  selection: ProviderSelectionState,
  isModelLoading: boolean,
): string {
  const selectedModeId = selection.modeId.trim();
  if (isModelLoading) {
    return selectedModeId;
  }
  const modeIds = selection.modeOptions.map((mode) => mode.id);
  return modeIds.includes(selectedModeId) ? selectedModeId : (modeIds[0] ?? "");
}

export function resolveEffectiveComposerThinkingOptionId(
  selection: ProviderSelectionState,
  effectiveModelId: string,
): string {
  const selectedThinkingOptionId = selection.thinkingOptionId.trim();
  if (selectedThinkingOptionId) {
    return selectedThinkingOptionId;
  }

  const selectedModelDefinition =
    selection.availableModels.find((model) => model.id === effectiveModelId) ?? null;
  return selectedModelDefinition?.defaultThinkingOptionId ?? "";
}

export function buildDraftCommandTarget(input: {
  selection: ProviderSelectionState;
  cwd: string;
  effectiveModelId: string;
  effectiveThinkingOptionId: string;
  providerOptions?: Record<string, unknown>;
}): DraftCommandTarget {
  const cwd = input.cwd.trim();
  if (!cwd) {
    return { status: "needs-project" };
  }
  if (!input.selection.provider) {
    return { status: "needs-provider" };
  }

  const config = {
    provider: input.selection.provider,
    cwd,
    ...(input.selection.modeOptions.length > 0 && input.selection.modeId !== ""
      ? { modeId: input.selection.modeId }
      : {}),
    ...(input.effectiveModelId ? { model: input.effectiveModelId } : {}),
    ...(input.effectiveThinkingOptionId
      ? { thinkingOptionId: input.effectiveThinkingOptionId }
      : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
  };
  return { status: "ready", config };
}

export function resolveSubmissionReadiness(input: {
  text: string;
  allowsEmptyAutoSubmit: boolean;
  providerCount: number;
  selection: {
    provider: AgentProvider | string | null;
    modelId: string;
    availableModels: readonly unknown[];
    isModelLoading: boolean;
  };
  autoSubmitConfig: { provider: string; model: string | null } | null;
  workspaceDirectory: string | null;
  isConnected: boolean;
}): ProviderSelectionReadiness {
  if (!input.allowsEmptyAutoSubmit && !input.text.trim()) {
    return {
      ok: false,
      code: "initial_prompt_required",
      reason: i18n.t("providerSelection.readiness.initialPromptRequired"),
    };
  }
  if (!input.isConnected) {
    return {
      ok: false,
      code: "host_disconnected",
      reason: i18n.t("providerSelection.readiness.hostDisconnected"),
    };
  }
  if (input.providerCount === 0) {
    return {
      ok: false,
      code: "no_providers",
      reason: i18n.t("providerSelection.readiness.noProviders"),
    };
  }
  if (!(input.autoSubmitConfig?.provider ?? input.selection.provider)) {
    return {
      ok: false,
      code: "select_model",
      reason: i18n.t("providerSelection.selectModel"),
    };
  }
  if (input.selection.isModelLoading) {
    return {
      ok: false,
      code: "model_defaults_loading",
      reason: i18n.t("providerSelection.readiness.modelDefaultsLoading"),
    };
  }
  const hasSelectedModel = Boolean(input.autoSubmitConfig?.model ?? input.selection.modelId);
  if (!hasSelectedModel && input.selection.availableModels.length > 0) {
    return {
      ok: false,
      code: "no_model_available",
      reason: i18n.t("providerSelection.readiness.noModelAvailable"),
    };
  }
  if (!input.workspaceDirectory) {
    return {
      ok: false,
      code: "workspace_directory_not_found",
      reason: i18n.t("providerSelection.readiness.workspaceDirectoryNotFound"),
    };
  }
  return { ok: true };
}
