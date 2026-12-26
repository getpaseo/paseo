import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import { getNextActiveIndex } from "@/components/ui/combobox-keyboard";
import {
  MODEL_BROWSER_CREATE_PROFILE_KEY,
  filterAndRankProfileRows,
  modelBrowserModelKey,
  modelBrowserProfileKey,
  type ModelBrowserKeyEvent,
  type NavigableProfileRow,
} from "@/components/model-browser-view";
import {
  partitionProviderModels,
  type ModelFoldKind,
  type ProviderModelPartition,
} from "@/provider-selection/model-curation";
import {
  compareLocaleStrings,
  type ProviderSelectionModelRow,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";

/**
 * The desktop model picker: a rail of Profiles and providers beside the open entry's list, or a
 * single list when there is only one provider to show. A query replaces both panes with ranked
 * results from every provider, folded models included.
 *
 * Everything the picker shows and every key it handles is derived here, so the view only renders
 * the projection and sends the user's actions back through `reduceModelPicker`.
 */

export const MODEL_PICKER_PROFILES_RAIL_KEY = "profiles";

const TWO_PANE_HEIGHT = 392;
const SINGLE_PANE_MIN_HEIGHT = 220;
const SINGLE_PANE_CHROME_HEIGHT = 96;
const LIST_ROW_HEIGHT = 36;

export type ModelPickerLayout = "twoPane" | "singlePane";
export type ModelPickerFocus = "rail" | "list";

export interface ModelPickerInput<TProfile extends NavigableProfileRow = NavigableProfileRow> {
  providers: readonly ProviderSelectorProvider[];
  /** `null` when the surface offers no profiles. */
  profiles: readonly TProfile[] | null;
  canCreateProfile: boolean;
  selectedProvider: string;
  selectedModel: string;
}

export interface ModelPickerState {
  query: string;
  /** The open rail entry: `MODEL_PICKER_PROFILES_RAIL_KEY` or a provider id. */
  railKey: string;
  focus: ModelPickerFocus;
  /** The row the user moved to. `null` falls back to the selected model or the first row. */
  activeKey: string | null;
  /** Folds the user opened or closed, by provider. Others follow the partition's default. */
  foldOverrides: Readonly<Record<string, boolean>>;
}

export type ModelPickerAction =
  | { kind: "query"; query: string }
  | { kind: "selectRail"; railKey: string }
  | { kind: "activate"; key: string }
  | { kind: "toggleFold"; providerId: string; expanded: boolean };

export type ModelPickerRailItem =
  | { kind: "profiles"; key: typeof MODEL_PICKER_PROFILES_RAIL_KEY }
  | {
      kind: "provider";
      key: string;
      providerId: string;
      label: string;
      status: "ready" | "loading" | "error";
      /** The first errored provider after ready ones; the rail draws a divider above it. */
      startsErrorGroup: boolean;
    };

export type ModelPickerListItem<TProfile extends NavigableProfileRow = NavigableProfileRow> =
  | {
      kind: "model";
      key: string;
      row: ProviderSelectionModelRow;
      /** Search only: the fold this model sits behind while browsing. */
      tag: ModelFoldKind;
    }
  | {
      kind: "fold";
      key: string;
      providerId: string;
      foldKind: "older" | "all";
      count: number;
      expanded: boolean;
    }
  | { kind: "profile"; key: string; profile: TProfile }
  | { kind: "createProfile"; key: typeof MODEL_BROWSER_CREATE_PROFILE_KEY };

export type ModelPickerPane<TProfile extends NavigableProfileRow = NavigableProfileRow> =
  | {
      kind: "provider";
      providerId: string;
      label: string;
      /** Single-pane only: profiles listed above this provider's models. */
      profiles: ModelPickerListItem<TProfile>[];
      /** Provider models, optional fold row, and trailing create-profile row in single-pane mode. */
      models: ModelPickerListItem<TProfile>[];
      items: ModelPickerListItem<TProfile>[];
    }
  | {
      kind: "providerLoading";
      providerId: string;
      label: string;
      /** Single-pane only: profiles kept usable while the provider catalog loads. */
      profiles: ModelPickerListItem<TProfile>[];
      items: ModelPickerListItem<TProfile>[];
    }
  | {
      kind: "providerError";
      providerId: string;
      label: string;
      message: string;
      /** Single-pane only: profiles kept usable when the provider catalog fails. */
      profiles: ModelPickerListItem<TProfile>[];
      items: ModelPickerListItem<TProfile>[];
    }
  | { kind: "profiles"; items: ModelPickerListItem<TProfile>[] }
  | {
      kind: "search";
      profiles: ModelPickerListItem<TProfile>[];
      models: ModelPickerListItem<TProfile>[];
      items: ModelPickerListItem<TProfile>[];
    }
  | { kind: "noMatches"; query: string; items: [] };

export interface ModelPickerProjection<TProfile extends NavigableProfileRow = NavigableProfileRow> {
  layout: ModelPickerLayout;
  rail: ModelPickerRailItem[];
  railKey: string;
  focus: ModelPickerFocus;
  pane: ModelPickerPane<TProfile>;
  /** The highlighted list row; `null` while the rail has focus. */
  activeKey: string | null;
}

export type ModelPickerKeyResult =
  | { kind: "state"; state: ModelPickerState }
  | { kind: "selectModel"; provider: string; modelId: string }
  | { kind: "applyProfile"; profileId: string }
  | { kind: "createProfile" }
  | null;

export function modelPickerFoldKey(providerId: string): string {
  return `fold:${providerId}`;
}

/** Two panes only when there are several providers to switch between; a single provider keeps a
 * compact single-pane list (with any matching profiles in a section above its models). */
export function resolveModelPickerLayout(input: ModelPickerInput): ModelPickerLayout {
  return input.providers.length > 1 ? "twoPane" : "singlePane";
}

/**
 * The popover keeps one height for its whole life, so switching providers, opening a fold, or
 * searching never moves it. A single pane sizes to all its rows, profiles and folded ones included.
 */
export function resolveModelPickerHeight(input: ModelPickerInput): number {
  if (resolveModelPickerLayout(input) === "twoPane") return TWO_PANE_HEIGHT;
  const provider = input.providers[0];
  const providerRows = provider ? countAllRows(provider) : 0;
  let profileRows = 0;
  if (input.profiles !== null) {
    if (input.profiles.length > 0) {
      // Profiles rows plus the Profiles and provider section headings.
      profileRows = input.profiles.length + 2;
    } else if (input.canCreateProfile) {
      profileRows = 1;
    }
  }
  return clamp(
    SINGLE_PANE_CHROME_HEIGHT + (providerRows + profileRows) * LIST_ROW_HEIGHT,
    SINGLE_PANE_MIN_HEIGHT,
    TWO_PANE_HEIGHT,
  );
}

export function createModelPickerState(input: ModelPickerInput): ModelPickerState {
  return {
    query: "",
    railKey: resolveInitialRailKey(input),
    focus: "list",
    activeKey: null,
    foldOverrides: {},
  };
}

export function reduceModelPicker(
  state: ModelPickerState,
  action: ModelPickerAction,
): ModelPickerState {
  switch (action.kind) {
    case "query":
      return { ...state, query: action.query, activeKey: null };
    case "selectRail":
      return { ...state, railKey: action.railKey, activeKey: null };
    case "activate":
      return { ...state, activeKey: action.key, focus: "list" };
    case "toggleFold":
      return {
        ...state,
        foldOverrides: { ...state.foldOverrides, [action.providerId]: action.expanded },
      };
  }
}

export function projectModelPicker<TProfile extends NavigableProfileRow>(
  input: ModelPickerInput<TProfile>,
  state: ModelPickerState,
): ModelPickerProjection<TProfile> {
  const layout = resolveModelPickerLayout(input);
  const rail = layout === "twoPane" ? buildRail(input) : [];
  const railKey = resolveRailKey(input, state, layout, rail);
  const normalizedQuery = normalizeQuery(state.query);
  const pane = normalizedQuery
    ? buildSearchPane(input, normalizedQuery, state.query.trim())
    : buildBrowsePane(input, state, layout, railKey);
  const focus: ModelPickerFocus =
    layout === "twoPane" && !normalizedQuery && state.focus === "rail" ? "rail" : "list";
  return {
    layout,
    rail,
    railKey,
    focus,
    pane,
    activeKey: focus === "list" ? resolveActiveKey(input, state, pane) : null,
  };
}

/**
 * Resolves a keydown into the next state or a pick, or `null` when the key belongs to text editing,
 * a focused button, or the host (an unclaimed Escape closes the picker).
 */
export function resolveModelPickerKey<TProfile extends NavigableProfileRow>(
  input: ModelPickerInput<TProfile>,
  state: ModelPickerState,
  options: { event: ModelBrowserKeyEvent; focusedControlOwnsEnter: boolean },
): ModelPickerKeyResult {
  const { event } = options;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const projection = projectModelPicker(input, state);

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    return moveActive(projection, state, event.key);
  }
  if (event.shiftKey) return null;

  if (event.key === "Escape") {
    return state.query.length > 0
      ? { kind: "state", state: reduceModelPicker(state, { kind: "query", query: "" }) }
      : null;
  }

  if (event.key === "Enter") {
    if (options.focusedControlOwnsEnter) return null;
    if (projection.focus === "rail") return enterList(projection, state);
    return activateItem(projection, state);
  }

  const browsingTwoPanes = projection.layout === "twoPane" && state.query.trim().length === 0;
  if (!browsingTwoPanes) return null;
  if (event.key === "ArrowRight" && projection.focus === "rail") {
    return enterList(projection, state);
  }
  if (event.key === "ArrowLeft" && projection.focus === "list") {
    return { kind: "state", state: { ...state, focus: "rail", activeKey: null } };
  }
  return null;
}

function moveActive(
  projection: ModelPickerProjection,
  state: ModelPickerState,
  key: "ArrowDown" | "ArrowUp",
): ModelPickerKeyResult {
  if (projection.focus === "rail") {
    const nextKey = stepKey(
      projection.rail.map((item) => item.key),
      projection.railKey,
      key,
    );
    return nextKey
      ? { kind: "state", state: reduceModelPicker(state, { kind: "selectRail", railKey: nextKey }) }
      : null;
  }
  const nextKey = stepKey(
    projection.pane.items.map((item) => item.key),
    projection.activeKey,
    key,
  );
  return nextKey
    ? { kind: "state", state: reduceModelPicker(state, { kind: "activate", key: nextKey }) }
    : null;
}

function enterList(
  projection: ModelPickerProjection,
  state: ModelPickerState,
): ModelPickerKeyResult {
  if (projection.pane.items.length === 0) return null;
  return { kind: "state", state: { ...state, focus: "list", activeKey: null } };
}

function activateItem(
  projection: ModelPickerProjection,
  state: ModelPickerState,
): ModelPickerKeyResult {
  const item = projection.pane.items.find((entry) => entry.key === projection.activeKey);
  if (!item) return null;
  switch (item.kind) {
    case "model":
      return { kind: "selectModel", provider: item.row.provider, modelId: item.row.modelId };
    case "profile":
      return { kind: "applyProfile", profileId: item.profile.id };
    case "createProfile":
      return { kind: "createProfile" };
    case "fold":
      return {
        kind: "state",
        state: reduceModelPicker(
          { ...state, activeKey: item.key },
          { kind: "toggleFold", providerId: item.providerId, expanded: !item.expanded },
        ),
      };
  }
}

function stepKey(
  keys: readonly string[],
  currentKey: string | null,
  key: "ArrowDown" | "ArrowUp",
): string | null {
  const currentIndex = currentKey ? keys.indexOf(currentKey) : -1;
  const nextIndex = getNextActiveIndex({ currentIndex, itemCount: keys.length, key });
  return nextIndex >= 0 ? (keys[nextIndex] ?? null) : null;
}

function resolveActiveKey(
  input: ModelPickerInput,
  state: ModelPickerState,
  pane: ModelPickerPane,
): string | null {
  const { items } = pane;
  if (items.length === 0) return null;
  if (state.activeKey && items.some((item) => item.key === state.activeKey)) {
    return state.activeKey;
  }
  if (pane.kind === "provider") {
    const selectedKey = modelBrowserModelKey(`${input.selectedProvider}:${input.selectedModel}`);
    if (items.some((item) => item.key === selectedKey)) return selectedKey;
  }
  return items[0].key;
}

function resolveInitialRailKey(input: ModelPickerInput): string {
  const selected = input.providers.find((provider) => provider.id === input.selectedProvider);
  if (selected) return selected.id;
  if (resolveModelPickerLayout(input) === "twoPane" && (input.profiles?.length ?? 0) > 0) {
    return MODEL_PICKER_PROFILES_RAIL_KEY;
  }
  const ready = input.providers.find((provider) => provider.modelSelection.kind === "models");
  return (ready ?? input.providers[0])?.id ?? MODEL_PICKER_PROFILES_RAIL_KEY;
}

function resolveRailKey(
  input: ModelPickerInput,
  state: ModelPickerState,
  layout: ModelPickerLayout,
  rail: readonly ModelPickerRailItem[],
): string {
  if (layout === "singlePane") return input.providers[0]?.id ?? MODEL_PICKER_PROFILES_RAIL_KEY;
  if (rail.some((item) => item.key === state.railKey)) return state.railKey;
  return rail[0]?.key ?? MODEL_PICKER_PROFILES_RAIL_KEY;
}

/** Orders providers with working (ready/loading) ones first and errored ones last. */
export function orderProvidersForPicker(providers: readonly ProviderSelectorProvider[]): {
  ordered: ProviderSelectorProvider[];
  firstErroredId: string | null;
} {
  const working = providers.filter((provider) => provider.modelSelection.kind !== "error");
  const errored = providers.filter((provider) => provider.modelSelection.kind === "error");
  return {
    ordered: [...working, ...errored],
    firstErroredId: working.length > 0 ? (errored[0]?.id ?? null) : null,
  };
}

function buildRail(input: ModelPickerInput): ModelPickerRailItem[] {
  const { ordered, firstErroredId } = orderProvidersForPicker(input.providers);
  const providerItems = ordered.map((provider) =>
    buildProviderRailItem(provider, provider.id === firstErroredId),
  );
  if (input.profiles === null) return providerItems;
  return [{ kind: "profiles", key: MODEL_PICKER_PROFILES_RAIL_KEY }, ...providerItems];
}

function buildProviderRailItem(
  provider: ProviderSelectorProvider,
  startsErrorGroup: boolean,
): Extract<ModelPickerRailItem, { kind: "provider" }> {
  const selection = provider.modelSelection;
  const base = {
    kind: "provider" as const,
    key: provider.id,
    providerId: provider.id,
    label: provider.label,
    startsErrorGroup,
  };
  if (selection.kind === "loading") return { ...base, status: "loading" };
  if (selection.kind === "error") return { ...base, status: "error" };
  return { ...base, status: "ready" };
}

function buildBrowsePane<TProfile extends NavigableProfileRow>(
  input: ModelPickerInput<TProfile>,
  state: ModelPickerState,
  layout: ModelPickerLayout,
  railKey: string,
): ModelPickerPane<TProfile> {
  if (railKey === MODEL_PICKER_PROFILES_RAIL_KEY) {
    return { kind: "profiles", items: buildProfileItems(input) };
  }
  const provider = input.providers.find((entry) => entry.id === railKey);
  if (!provider) return { kind: "profiles", items: buildProfileItems(input) };
  const singlePaneProfiles: ModelPickerListItem<TProfile>[] =
    layout === "singlePane" && input.profiles !== null && input.profiles.length > 0
      ? input.profiles.map((profile) => toProfileItem(profile))
      : [];
  const selection = provider.modelSelection;
  if (selection.kind === "loading") {
    return {
      kind: "providerLoading",
      providerId: provider.id,
      label: provider.label,
      profiles: singlePaneProfiles,
      items: singlePaneProfiles,
    };
  }
  if (selection.kind === "error") {
    return {
      kind: "providerError",
      providerId: provider.id,
      label: provider.label,
      message: selection.message,
      profiles: singlePaneProfiles,
      items: singlePaneProfiles,
    };
  }
  const partition = partitionFor(input, provider);
  const providerModels = buildProviderItems<TProfile>(provider.id, partition, state);
  if (layout === "singlePane" && input.profiles !== null) {
    if (singlePaneProfiles.length > 0) {
      return {
        kind: "provider",
        providerId: provider.id,
        label: provider.label,
        profiles: singlePaneProfiles,
        models: providerModels,
        items: [...singlePaneProfiles, ...providerModels],
      };
    }
    if (input.canCreateProfile) {
      const modelsWithCreate: ModelPickerListItem<TProfile>[] = [
        ...providerModels,
        { kind: "createProfile", key: MODEL_BROWSER_CREATE_PROFILE_KEY },
      ];
      return {
        kind: "provider",
        providerId: provider.id,
        label: provider.label,
        profiles: [],
        models: modelsWithCreate,
        items: modelsWithCreate,
      };
    }
  }
  return {
    kind: "provider",
    providerId: provider.id,
    label: provider.label,
    profiles: [],
    models: providerModels,
    items: providerModels,
  };
}

function buildProviderItems<TProfile extends NavigableProfileRow>(
  providerId: string,
  partition: ProviderModelPartition,
  state: ModelPickerState,
): ModelPickerListItem<TProfile>[] {
  const primary = partition.primary.map((row) => toModelItem<TProfile>(row, null));
  if (partition.foldKind === null) return primary;
  const expanded = state.foldOverrides[providerId] ?? partition.defaultExpanded;
  const fold: ModelPickerListItem<TProfile> = {
    kind: "fold",
    key: modelPickerFoldKey(providerId),
    providerId,
    foldKind: partition.foldKind,
    count: partition.folded.length,
    expanded,
  };
  const folded = expanded ? partition.folded.map((row) => toModelItem<TProfile>(row, null)) : [];
  return [...primary, fold, ...folded];
}

function buildProfileItems<TProfile extends NavigableProfileRow>(
  input: ModelPickerInput<TProfile>,
): ModelPickerListItem<TProfile>[] {
  const profiles = input.profiles ?? [];
  if (profiles.length === 0) {
    return input.canCreateProfile
      ? [{ kind: "createProfile", key: MODEL_BROWSER_CREATE_PROFILE_KEY }]
      : [];
  }
  return profiles.map((profile) => toProfileItem(profile));
}

const TIER_EXACT = 0;
const TIER_WHOLE_WORD = 1;
const TIER_PREFIX = 2;
const TIER_WORD_START = 3;
const TIER_SUBSTRING = 4;
const TIER_SUBSEQUENCE = 5;
const UNICODE_WHITESPACE = /\s/u;
const MAX_CACHED_QUERY_RESULTS = 32;

export interface SearchCandidate {
  row: ProviderSelectionModelRow;
  tag: ModelFoldKind;
}

interface PreparedSearchCandidate {
  candidate: SearchCandidate;
  folded: number;
  label: string;
  f0: string;
  f1: string;
  f2: string;
  f3: string;
}

interface ScoredSearchCandidate {
  candidate: SearchCandidate;
  tier: number;
  offset: number;
  spread: number;
  folded: number;
  label: string;
}

interface CandidateSearchCache {
  length: number;
  entries: PreparedSearchCandidate[];
  lastKey: string;
  lastMatches: PreparedSearchCandidate[];
  resultsByKey: Map<string, SearchCandidate[]>;
}

interface CachedProviderCandidates {
  providerCount: number;
  providers: readonly ProviderSelectorProvider[];
  selections: readonly ProviderSelectorProvider["modelSelection"][];
  rowCounts: readonly number[];
  shownModels: readonly (readonly string[] | undefined)[];
  candidates: SearchCandidate[];
}

const searchCandidatesByProviders = new WeakMap<
  readonly ProviderSelectorProvider[],
  CachedProviderCandidates
>();

const candidateSearchCacheByArray = new WeakMap<readonly SearchCandidate[], CandidateSearchCache>();

// Reusable scratch slots to avoid per-field and per-token MatchScore allocations.
let matchTier = 0;
let matchOffset = 0;
let matchSpread = 0;

function isWordBoundaryCode(code: number): boolean {
  return !((code >= 97 && code <= 122) || (code >= 48 && code <= 57));
}

function isWhitespaceAt(text: string, index: number, code: number): boolean {
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return UNICODE_WHITESPACE.test(text[index]);
}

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
  allowSubsequence: boolean,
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
  if (!allowSubsequence) return false;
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

  if (scoreTokenInField(token, firstChar, lastChar, f0, true)) {
    bestTier = matchTier;
    bestOffset = matchOffset;
    bestSpread = matchSpread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    f1 !== f0 &&
    scoreTokenInField(token, firstChar, lastChar, f1, bestTier >= TIER_SUBSEQUENCE) &&
    isBetterCandidateScore(matched, bestTier, bestOffset, bestSpread)
  ) {
    bestTier = matchTier;
    bestOffset = matchOffset;
    bestSpread = matchSpread;
    matched = true;
    if (bestTier === TIER_EXACT) return true;
  }

  if (
    scoreTokenInField(token, firstChar, lastChar, f2, bestTier >= TIER_SUBSEQUENCE) &&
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
    scoreTokenInField(token, firstChar, lastChar, f3, bestTier >= TIER_SUBSEQUENCE) &&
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

function scorePreparedModelFields(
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

function compareScoredCandidates(a: ScoredSearchCandidate, b: ScoredSearchCandidate): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.spread !== b.spread) return a.spread - b.spread;
  if (a.folded !== b.folded) return a.folded - b.folded;
  return compareLocaleStrings(a.label, b.label);
}

function compareEmptyQueryCandidates(a: SearchCandidate, b: SearchCandidate): number {
  const foldedDelta = Number(a.tag !== null) - Number(b.tag !== null);
  if (foldedDelta !== 0) return foldedDelta;
  return compareLocaleStrings(a.row.modelLabel, b.row.modelLabel);
}

function rememberCachedResult(
  map: Map<string, SearchCandidate[]>,
  key: string,
  value: SearchCandidate[],
): void {
  if (map.size >= MAX_CACHED_QUERY_RESULTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getCandidateSearchCache(
  candidates: readonly SearchCandidate[],
): CandidateSearchCache | undefined {
  const cached = candidateSearchCacheByArray.get(candidates);
  return cached && cached.length === candidates.length ? cached : undefined;
}

function getSearchCandidates(providers: readonly ProviderSelectorProvider[]): SearchCandidate[] {
  const cached = searchCandidatesByProviders.get(providers);
  if (cached && cached.providerCount === providers.length) {
    let matches = true;
    for (let i = 0; i < providers.length; i += 1) {
      const provider = providers[i];
      if (
        cached.providers[i] !== provider ||
        cached.selections[i] !== provider.modelSelection ||
        cached.shownModels[i] !== provider.shownModels ||
        (provider.modelSelection.kind === "models" &&
          cached.rowCounts[i] !== provider.modelSelection.rows.length)
      ) {
        matches = false;
        break;
      }
    }
    if (matches) return cached.candidates;
  }

  const candidates: SearchCandidate[] = [];
  const providerSnapshot: ProviderSelectorProvider[] = [];
  const selections: ProviderSelectorProvider["modelSelection"][] = [];
  const rowCounts: number[] = [];
  const shownModels: (readonly string[] | undefined)[] = [];

  for (let i = 0; i < providers.length; i += 1) {
    const provider = providers[i];
    providerSnapshot.push(provider);
    selections.push(provider.modelSelection);
    shownModels.push(provider.shownModels);
    if (provider.modelSelection.kind !== "models") {
      rowCounts.push(-1);
      continue;
    }
    const { rows } = provider.modelSelection;
    rowCounts.push(rows.length);
    const partition = partitionProviderModels(rows, provider.shownModels, "");
    for (let j = 0; j < partition.primary.length; j += 1) {
      candidates.push({ row: partition.primary[j], tag: null });
    }
    for (let j = 0; j < partition.folded.length; j += 1) {
      candidates.push({ row: partition.folded[j], tag: partition.foldKind });
    }
  }

  searchCandidatesByProviders.set(providers, {
    providerCount: providers.length,
    providers: providerSnapshot,
    selections,
    rowCounts,
    shownModels,
    candidates,
  });
  return candidates;
}

function buildSearchPane<TProfile extends NavigableProfileRow>(
  input: ModelPickerInput<TProfile>,
  normalizedQuery: string,
  displayQuery: string,
): ModelPickerPane<TProfile> {
  const profiles =
    input.profiles && input.profiles.length > 0
      ? filterAndRankProfileRows(input.profiles, normalizedQuery).map((profile) =>
          toProfileItem(profile),
        )
      : [];
  const candidates = getSearchCandidates(input.providers);
  const ranked = rankSearchMatches(candidates, normalizedQuery);
  if (profiles.length === 0 && ranked.length === 0) {
    return { kind: "noMatches", query: displayQuery, items: [] };
  }
  const models: ModelPickerListItem<TProfile>[] = [];
  for (let i = 0; i < ranked.length; i += 1) {
    const { row, tag } = ranked[i];
    models.push(toModelItem<TProfile>(row, tag));
  }
  return {
    kind: "search",
    profiles,
    models,
    items: profiles.length === 0 ? models : [...profiles, ...models],
  };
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

function finalizeRankedCandidates(scored: ScoredSearchCandidate[]): SearchCandidate[] {
  if (scored.length === 0) return [];
  if (scored.length === 1) return [scored[0].candidate];
  scored.sort(compareScoredCandidates);
  const ranked: SearchCandidate[] = [];
  for (let i = 0; i < scored.length; i += 1) {
    ranked.push(scored[i].candidate);
  }
  return ranked;
}

// The closer match wins wherever the model sits, so "opus 4.6" finds the folded Opus 4.6 before
// a shown model that only scatters "opus" across its id. Equal matches put shown models first,
// so "opus" leads with the current Opus.
export function rankSearchMatches(
  candidates: readonly SearchCandidate[],
  normalizedQuery: string,
): SearchCandidate[] {
  if (candidates.length === 0) return [];
  const tokens = tokenizeQuery(normalizedQuery);
  if (tokens.length === 0) {
    return [...candidates].sort(compareEmptyQueryCandidates);
  }

  const key = tokens.length === 1 ? tokens[0] : tokens.join(" ");
  const existing = getCandidateSearchCache(candidates);
  const cachedRanked = existing?.resultsByKey.get(key);
  if (cachedRanked) return cachedRanked;

  const { firstChars, lastChars } = buildTokenBoundaryChars(tokens);
  const scored: ScoredSearchCandidate[] = [];
  const matches: PreparedSearchCandidate[] = [];
  let entries: PreparedSearchCandidate[];

  if (existing) {
    entries = existing.entries;
    const source =
      existing.lastKey.length > 0 && key.startsWith(existing.lastKey)
        ? existing.lastMatches
        : entries;
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      if (
        scorePreparedModelFields(
          tokens,
          firstChars,
          lastChars,
          entry.f0,
          entry.f1,
          entry.f2,
          entry.f3,
        )
      ) {
        scored.push({
          candidate: entry.candidate,
          tier: matchTier,
          offset: matchOffset,
          spread: matchSpread,
          folded: entry.folded,
          label: entry.label,
        });
        matches.push(entry);
      }
    }
  } else {
    entries = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const { row } = candidate;
      const label = row.modelLabel;
      const f0 = label.toLowerCase();
      const f1 = row.modelId.toLowerCase();
      const f2 = row.providerLabel.toLowerCase();
      const f3 =
        row.description && row.description !== row.modelId ? row.description.toLowerCase() : "";
      const folded = candidate.tag === null ? 0 : 1;
      const entry: PreparedSearchCandidate = { candidate, folded, label, f0, f1, f2, f3 };
      entries.push(entry);
      if (scorePreparedModelFields(tokens, firstChars, lastChars, f0, f1, f2, f3)) {
        scored.push({
          candidate,
          tier: matchTier,
          offset: matchOffset,
          spread: matchSpread,
          folded,
          label,
        });
        matches.push(entry);
      }
    }
  }

  const ranked = finalizeRankedCandidates(scored);

  if (existing) {
    existing.lastKey = key;
    existing.lastMatches = matches;
    rememberCachedResult(existing.resultsByKey, key, ranked);
  } else {
    const resultsByKey = new Map<string, SearchCandidate[]>();
    resultsByKey.set(key, ranked);
    candidateSearchCacheByArray.set(candidates, {
      length: candidates.length,
      entries,
      lastKey: key,
      lastMatches: matches,
      resultsByKey,
    });
  }

  return ranked;
}

function partitionFor(
  input: ModelPickerInput,
  provider: ProviderSelectorProvider,
): ProviderModelPartition {
  const rows = provider.modelSelection.kind === "models" ? provider.modelSelection.rows : [];
  const selectedModel = provider.id === input.selectedProvider ? input.selectedModel : "";
  return partitionProviderModels(rows, provider.shownModels, selectedModel);
}

function countAllRows(provider: ProviderSelectorProvider): number {
  if (provider.modelSelection.kind !== "models") return 0;
  const partition = partitionProviderModels(provider.modelSelection.rows, provider.shownModels, "");
  const foldRow = partition.foldKind === null ? 0 : 1;
  return provider.modelSelection.rows.length + foldRow;
}

function toModelItem<TProfile extends NavigableProfileRow>(
  row: ProviderSelectionModelRow,
  tag: ModelFoldKind,
): ModelPickerListItem<TProfile> {
  return { kind: "model", key: modelBrowserModelKey(row.favoriteKey), row, tag };
}

function toProfileItem<TProfile extends NavigableProfileRow>(
  profile: TProfile,
): ModelPickerListItem<TProfile> {
  return { kind: "profile", key: modelBrowserProfileKey(profile.id), profile };
}

function normalizeQuery(value: string): string {
  return value.trim().toLowerCase();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
