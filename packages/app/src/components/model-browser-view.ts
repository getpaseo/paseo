import { tokenizeQuery } from "@getpaseo/protocol/search/text-match";
import { getNextActiveIndex } from "@/components/ui/combobox-keyboard";
import {
  compareLocaleStrings,
  filterAndRankModelRows,
  getAllProviderModelRows,
  getProviderModelRows,
  preparedSearchScore,
  scorePreparedTwoFields,
  type ProviderSelectionModelRow,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";

export type ModelBrowserView =
  | { kind: "all" }
  | { kind: "provider"; providerId: string; providerLabel: string };

/** A profile's model reference; used to match profiles back to model rows. */
export interface ModelProfileRef {
  provider: string;
  modelId: string;
}

/**
 * Groups profiles by `provider:modelId`, skipping profiles that name no model.
 * Pure so the model browser can test it apart from the component tree.
 */
export function groupProfilesByProviderModel<T extends ModelProfileRef>(
  refs: readonly T[],
): Map<string, T[]> {
  const lookup = new Map<string, T[]>();
  for (const ref of refs) {
    const modelId = ref.modelId.trim();
    if (!modelId) {
      continue;
    }
    const key = `${ref.provider}:${modelId}`;
    const existing = lookup.get(key);
    if (existing) {
      existing.push(ref);
    } else {
      lookup.set(key, [ref]);
    }
  }
  return lookup;
}

/** What a profile row offers search: its name and its "Claude Code · Opus 5 · Plan" summary. */
export interface SearchableProfileRow {
  name: string;
  summary: string;
}

interface PreparedProfileEntry<T extends SearchableProfileRow> {
  row: T;
  f0: string;
  f1: string;
}

const MAX_CACHED_PROFILE_QUERY_RESULTS = 32;

interface ProfileSearchCache<T extends SearchableProfileRow> {
  length: number;
  entries: PreparedProfileEntry<T>[];
  lastKey: string;
  lastMatches: PreparedProfileEntry<T>[];
  resultsByKey: Map<string, T[]>;
}

interface ScoredProfileRow<T extends SearchableProfileRow> {
  row: T;
  tier: number;
  offset: number;
  spread: number;
}

const profileSearchCacheByRows = new WeakMap<
  readonly SearchableProfileRow[],
  ProfileSearchCache<SearchableProfileRow>
>();

function getProfileSearchCache<T extends SearchableProfileRow>(
  rows: readonly T[],
): ProfileSearchCache<T> | undefined {
  const cached = profileSearchCacheByRows.get(rows) as ProfileSearchCache<T> | undefined;
  return cached && cached.length === rows.length ? cached : undefined;
}

function rememberProfileResult<T>(map: Map<string, T[]>, key: string, value: T[]): void {
  if (map.size >= MAX_CACHED_PROFILE_QUERY_RESULTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function compareScoredProfileRows<T extends SearchableProfileRow>(
  a: ScoredProfileRow<T>,
  b: ScoredProfileRow<T>,
): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.offset !== b.offset) return a.offset - b.offset;
  if (a.spread !== b.spread) return a.spread - b.spread;
  return compareLocaleStrings(a.row.name, b.row.name);
}

/** Profiles matching the query, best first. An empty query keeps every profile in order. */
export function filterAndRankProfileRows<T extends SearchableProfileRow>(
  rows: readonly T[],
  normalizedQuery: string,
): T[] {
  if (!normalizedQuery) return [...rows];
  if (rows.length === 0) return [];
  const tokens = tokenizeQuery(normalizedQuery);
  if (tokens.length === 0) {
    return [...rows].sort((a, b) => compareLocaleStrings(a.name, b.name));
  }

  const key = tokens.length === 1 ? tokens[0] : tokens.join(" ");
  const existing = getProfileSearchCache(rows);
  const cachedRanked = existing?.resultsByKey.get(key);
  if (cachedRanked) return cachedRanked;

  const firstChars: string[] = [];
  const lastChars: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    firstChars.push(token[0]);
    lastChars.push(token[token.length - 1]);
  }

  const scored: ScoredProfileRow<T>[] = [];
  const matches: PreparedProfileEntry<T>[] = [];
  let entries: PreparedProfileEntry<T>[];

  if (existing) {
    entries = existing.entries;
    const source =
      existing.lastKey.length > 0 && key.startsWith(existing.lastKey)
        ? existing.lastMatches
        : entries;
    for (let i = 0; i < source.length; i += 1) {
      const entry = source[i];
      if (scorePreparedTwoFields(tokens, firstChars, lastChars, entry.f0, entry.f1)) {
        scored.push({
          row: entry.row,
          tier: preparedSearchScore.tier,
          offset: preparedSearchScore.offset,
          spread: preparedSearchScore.spread,
        });
        matches.push(entry);
      }
    }
  } else {
    entries = [];
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const f0 = row.name.toLowerCase();
      const f1 = row.summary.toLowerCase();
      const entry: PreparedProfileEntry<T> = { row, f0, f1 };
      entries.push(entry);
      if (scorePreparedTwoFields(tokens, firstChars, lastChars, f0, f1)) {
        scored.push({
          row,
          tier: preparedSearchScore.tier,
          offset: preparedSearchScore.offset,
          spread: preparedSearchScore.spread,
        });
        matches.push(entry);
      }
    }
  }

  let ranked: T[];
  if (scored.length === 0) {
    ranked = [];
  } else if (scored.length === 1) {
    ranked = [scored[0].row];
  } else {
    scored.sort(compareScoredProfileRows);
    ranked = [];
    for (let i = 0; i < scored.length; i += 1) {
      ranked.push(scored[i].row);
    }
  }

  if (existing) {
    existing.lastKey = key;
    existing.lastMatches = matches;
    rememberProfileResult(existing.resultsByKey, key, ranked);
  } else {
    const resultsByKey = new Map<string, T[]>();
    resultsByKey.set(key, ranked);
    profileSearchCacheByRows.set(rows, {
      length: rows.length,
      entries,
      lastKey: key,
      lastMatches: matches,
      resultsByKey,
    } as ProfileSearchCache<SearchableProfileRow>);
  }

  return ranked;
}

/** What the root view shows: the provider drill-down, or ranked cross-provider results. */
export type ModelBrowserAllView<T extends SearchableProfileRow> =
  | { kind: "browse" }
  | { kind: "searchResults"; profiles: T[]; rows: ProviderSelectionModelRow[] }
  | { kind: "noSearchMatches" };

export function resolveModelBrowserAllView<T extends SearchableProfileRow>({
  providers,
  profiles,
  normalizedQuery,
}: {
  providers: ProviderSelectorProvider[];
  profiles: readonly T[];
  normalizedQuery: string;
}): ModelBrowserAllView<T> {
  if (!normalizedQuery) {
    return { kind: "browse" };
  }
  const rows = filterAndRankModelRows(getAllProviderModelRows(providers), normalizedQuery);
  const matchedProfiles = filterAndRankProfileRows(profiles, normalizedQuery);
  if (rows.length === 0 && matchedProfiles.length === 0) {
    return { kind: "noSearchMatches" };
  }
  return { kind: "searchResults", profiles: matchedProfiles, rows };
}

/** Where the picker lands when it opens. A sole provider skips the redundant root view. */
export function resolveInitialModelBrowserView({
  providers,
  selectedProvider,
  selectedModel,
  hasProfiles,
}: {
  providers: ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  hasProfiles: boolean;
}): ModelBrowserView {
  const singleProvider = providers.length === 1 ? providers[0] : undefined;
  if (singleProvider) {
    return {
      kind: "provider",
      providerId: singleProvider.id,
      providerLabel: singleProvider.label,
    };
  }

  if (hasProfiles) {
    return { kind: "all" };
  }

  if (selectedProvider.length > 0 && selectedModel.length > 0) {
    const provider = providers.find((entry) => entry.id === selectedProvider);
    if (provider) {
      return { kind: "provider", providerId: provider.id, providerLabel: provider.label };
    }
  }

  return { kind: "all" };
}

export const MODEL_BROWSER_KEYBOARD_KEYS = [
  "ArrowDown",
  "ArrowUp",
  "ArrowRight",
  "ArrowLeft",
  "Backspace",
  "Enter",
] as const;

export const MODEL_BROWSER_CREATE_PROFILE_KEY = "create-profile";

export function modelBrowserProfileKey(profileId: string): string {
  return `profile:${profileId}`;
}

export function modelBrowserProviderKey(providerId: string): string {
  return `provider:${providerId}`;
}

export function modelBrowserModelKey(favoriteKey: string): string {
  return `model:${favoriteKey}`;
}

/** A profile row shape needed to build the ordered keyboard navigation list. */
export interface NavigableProfileRow extends SearchableProfileRow {
  id: string;
  provider: string;
}

export type ModelBrowserNavItem =
  | { key: string; kind: "profile"; profileId: string }
  | { key: typeof MODEL_BROWSER_CREATE_PROFILE_KEY; kind: "createProfile" }
  | { key: string; kind: "provider"; providerId: string; providerLabel: string }
  | { key: string; kind: "model"; provider: string; modelId: string; modelIndex: number };

export type ModelBrowserProfileSection<TProfile extends NavigableProfileRow = NavigableProfileRow> =
    | { kind: "none" }
    | { kind: "createProfile" }
    | { kind: "profiles"; rows: TProfile[] }
    | { kind: "searchProfiles"; rows: TProfile[]; showModelsHeading: boolean };

export type ModelBrowserProjection<TProfile extends NavigableProfileRow = NavigableProfileRow> =
  | { kind: "providerLoading"; navItems: ModelBrowserNavItem[] }
  | { kind: "providerError"; providerId: string; message: string; navItems: ModelBrowserNavItem[] }
  | { kind: "empty"; navItems: ModelBrowserNavItem[] }
  | { kind: "noSearchMatches"; navItems: ModelBrowserNavItem[] }
  | {
      kind: "modelList";
      profileSection: ModelBrowserProfileSection<TProfile>;
      modelRows: ProviderSelectionModelRow[];
      showProviderLabel: boolean;
      navItems: ModelBrowserNavItem[];
    }
  | {
      kind: "browse";
      profileSection: ModelBrowserProfileSection<TProfile>;
      providers: ProviderSelectorProvider[];
      showProvidersHeading: boolean;
      isEmpty: boolean;
      navItems: ModelBrowserNavItem[];
    };

export interface ModelBrowserProjectionInput<
  TProfile extends NavigableProfileRow = NavigableProfileRow,
> {
  view: ModelBrowserView;
  providers: ProviderSelectorProvider[];
  profiles: readonly TProfile[] | null;
  canCreateProfileRow: boolean;
  normalizedQuery: string;
}

function toProfileNavItems(rows: readonly NavigableProfileRow[]): ModelBrowserNavItem[] {
  return rows.map((row) => ({
    key: modelBrowserProfileKey(row.id),
    kind: "profile",
    profileId: row.id,
  }));
}

function profileSectionToNavItems<TProfile extends NavigableProfileRow>(
  section: ModelBrowserProfileSection<TProfile>,
): ModelBrowserNavItem[] {
  if (section.kind === "none") return [];
  if (section.kind === "createProfile") {
    return [{ key: MODEL_BROWSER_CREATE_PROFILE_KEY, kind: "createProfile" }];
  }
  return toProfileNavItems(section.rows);
}

function resolveBrowseProfileSection<TProfile extends NavigableProfileRow>(
  rows: readonly TProfile[] | null,
  canCreateProfileRow: boolean,
): ModelBrowserProfileSection<TProfile> {
  if (rows === null) return { kind: "none" };
  if (rows.length > 0) return { kind: "profiles", rows: [...rows] };
  return canCreateProfileRow ? { kind: "createProfile" } : { kind: "none" };
}

function resolveProviderProfileSection<TProfile extends NavigableProfileRow>({
  providerProfiles,
  canCreateProfileRow,
  normalizedQuery,
  hasModelRows,
}: {
  providerProfiles: readonly TProfile[] | null;
  canCreateProfileRow: boolean;
  normalizedQuery: string;
  hasModelRows: boolean;
}): ModelBrowserProfileSection<TProfile> {
  if (providerProfiles === null) return { kind: "none" };
  if (normalizedQuery.length === 0) {
    return resolveBrowseProfileSection(providerProfiles, canCreateProfileRow);
  }
  const matched = filterAndRankProfileRows(providerProfiles, normalizedQuery);
  return matched.length > 0
    ? { kind: "searchProfiles", rows: matched, showModelsHeading: hasModelRows }
    : { kind: "none" };
}

function toProviderNavItems(providers: readonly ProviderSelectorProvider[]): ModelBrowserNavItem[] {
  return providers.map((provider) => ({
    key: modelBrowserProviderKey(provider.id),
    kind: "provider",
    providerId: provider.id,
    providerLabel: provider.label,
  }));
}

function toModelNavItems(rows: readonly ProviderSelectionModelRow[]): ModelBrowserNavItem[] {
  return rows.map((row, modelIndex) => ({
    key: modelBrowserModelKey(row.favoriteKey),
    kind: "model",
    provider: row.provider,
    modelId: row.modelId,
    modelIndex,
  }));
}

function resolveProviderProjection<TProfile extends NavigableProfileRow>({
  providerId,
  providers,
  profiles,
  canCreateProfileRow,
  normalizedQuery,
}: {
  providerId: string;
  providers: ProviderSelectorProvider[];
  profiles: readonly TProfile[] | null;
  canCreateProfileRow: boolean;
  normalizedQuery: string;
}): ModelBrowserProjection<TProfile> {
  const provider = providers.find((entry) => entry.id === providerId) ?? null;
  if (!provider) return { kind: "empty", navItems: [] };
  if (provider.modelSelection.kind === "loading") return { kind: "providerLoading", navItems: [] };
  if (provider.modelSelection.kind === "error") {
    return {
      kind: "providerError",
      providerId,
      message: provider.modelSelection.message,
      navItems: [],
    };
  }

  const modelRows = filterAndRankModelRows(getProviderModelRows(provider), normalizedQuery);
  const providerProfiles =
    profiles !== null ? profiles.filter((row) => row.provider === providerId) : null;
  const profileSection = resolveProviderProfileSection({
    providerProfiles,
    canCreateProfileRow,
    normalizedQuery,
    hasModelRows: modelRows.length > 0,
  });

  if (modelRows.length === 0 && profileSection.kind === "none") {
    return { kind: "empty", navItems: [] };
  }

  return {
    kind: "modelList",
    profileSection,
    modelRows,
    showProviderLabel: false,
    navItems: [...profileSectionToNavItems(profileSection), ...toModelNavItems(modelRows)],
  };
}

/**
 * Single source of truth for what ModelBrowser renders and the flat keyboard navigation order.
 * Deriving navItems directly from the projected sections keeps rendering and arrow keys in lockstep.
 */
export function resolveModelBrowserProjection<TProfile extends NavigableProfileRow>(
  input: ModelBrowserProjectionInput<TProfile>,
): ModelBrowserProjection<TProfile> {
  if (input.view.kind === "provider") {
    return resolveProviderProjection({
      providerId: input.view.providerId,
      providers: input.providers,
      profiles: input.profiles,
      canCreateProfileRow: input.canCreateProfileRow,
      normalizedQuery: input.normalizedQuery,
    });
  }

  const allView = resolveModelBrowserAllView({
    providers: input.providers,
    profiles: input.profiles ?? [],
    normalizedQuery: input.normalizedQuery,
  });

  if (allView.kind === "noSearchMatches") {
    return { kind: "noSearchMatches", navItems: [] };
  }

  if (allView.kind === "searchResults") {
    const profileSection: ModelBrowserProfileSection<TProfile> =
      allView.profiles.length > 0
        ? {
            kind: "searchProfiles",
            rows: allView.profiles,
            showModelsHeading: allView.rows.length > 0,
          }
        : { kind: "none" };
    return {
      kind: "modelList",
      profileSection,
      modelRows: allView.rows,
      showProviderLabel: true,
      navItems: [...profileSectionToNavItems(profileSection), ...toModelNavItems(allView.rows)],
    };
  }

  const profileSection = resolveBrowseProfileSection(input.profiles, input.canCreateProfileRow);

  return {
    kind: "browse",
    profileSection,
    providers: input.providers,
    showProvidersHeading: input.profiles !== null,
    isEmpty: input.profiles === null && input.providers.length === 0,
    navItems: [...profileSectionToNavItems(profileSection), ...toProviderNavItems(input.providers)],
  };
}

/**
 * Returns the flat visual order of keyboard-navigable rows for the current ModelBrowser state.
 */
export function resolveModelBrowserNavItems<TProfile extends NavigableProfileRow>(
  input: ModelBrowserProjectionInput<TProfile>,
): ModelBrowserNavItem[] {
  return resolveModelBrowserProjection(input).navItems;
}

export function resolveInitialModelBrowserActiveKey({
  items,
  view,
  normalizedQuery,
  selectedProvider,
  selectedModel,
  preferredKey,
}: {
  items: readonly ModelBrowserNavItem[];
  view: ModelBrowserView;
  normalizedQuery: string;
  selectedProvider: string;
  selectedModel: string;
  preferredKey?: string | null;
}): string | null {
  if (items.length === 0) return null;
  if (preferredKey && items.some((item) => item.key === preferredKey)) {
    return preferredKey;
  }
  if (normalizedQuery.length > 0) {
    return items[0].key;
  }
  if (view.kind === "provider" && selectedProvider.length > 0 && selectedModel.length > 0) {
    const selectedItem = items.find(
      (item) =>
        item.kind === "model" &&
        item.provider === selectedProvider &&
        item.modelId === selectedModel,
    );
    if (selectedItem) return selectedItem.key;
  }
  return items[0].key;
}

export function resolveActiveModelBrowserKey({
  explicitActiveKey,
  items,
  view,
  normalizedQuery,
  selectedProvider,
  selectedModel,
  preferredKey,
  suppressInitialActive = false,
}: {
  explicitActiveKey: string | null;
  items: readonly ModelBrowserNavItem[];
  view: ModelBrowserView;
  normalizedQuery: string;
  selectedProvider: string;
  selectedModel: string;
  preferredKey?: string | null;
  /** Skip initial highlight on native touch surfaces until the user navigates with a keyboard. */
  suppressInitialActive?: boolean;
}): string | null {
  if (explicitActiveKey && items.some((item) => item.key === explicitActiveKey)) {
    return explicitActiveKey;
  }
  if (suppressInitialActive) {
    return null;
  }
  return resolveInitialModelBrowserActiveKey({
    items,
    view,
    normalizedQuery,
    selectedProvider,
    selectedModel,
    preferredKey,
  });
}

export function moveModelBrowserActiveKey({
  items,
  activeKey,
  key,
}: {
  items: readonly ModelBrowserNavItem[];
  activeKey: string | null;
  key: "ArrowDown" | "ArrowUp";
}): string | null {
  if (items.length === 0) return null;
  const currentIndex = activeKey ? items.findIndex((item) => item.key === activeKey) : -1;
  const nextIndex = getNextActiveIndex({ currentIndex, itemCount: items.length, key });
  return nextIndex >= 0 ? (items[nextIndex]?.key ?? null) : null;
}

export type ModelBrowserKeyCommand =
  | { kind: "move"; nextKey: string }
  | { kind: "activate"; item: ModelBrowserNavItem }
  | { kind: "drillDown"; providerId: string; providerLabel: string }
  | { kind: "back"; providerId: string };

export interface ModelBrowserKeyEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

function hasModifierKey(event: ModelBrowserKeyEvent): boolean {
  return Boolean(event.metaKey || event.ctrlKey || event.altKey);
}

function resolveHierarchyKeyCommand({
  key,
  view,
  activeItem,
  searchQuery,
  canGoBack,
}: {
  key: string;
  view: ModelBrowserView;
  activeItem: ModelBrowserNavItem | null;
  searchQuery: string;
  canGoBack: boolean;
}): ModelBrowserKeyCommand | null {
  if (searchQuery.length > 0) return null;

  if (key === "ArrowRight" && activeItem?.kind === "provider") {
    return {
      kind: "drillDown",
      providerId: activeItem.providerId,
      providerLabel: activeItem.providerLabel,
    };
  }

  if ((key === "ArrowLeft" || key === "Backspace") && view.kind === "provider" && canGoBack) {
    return { kind: "back", providerId: view.providerId };
  }

  return null;
}

/**
 * Resolves a keydown inside ModelBrowser into a navigation command, or null when the key
 * belongs to text editing or a focused secondary control.
 */
export function resolveModelBrowserKeyCommand({
  event,
  view,
  items,
  activeKey,
  searchQuery,
  canGoBack,
  focusedControlOwnsEnter,
}: {
  event: ModelBrowserKeyEvent;
  view: ModelBrowserView;
  items: readonly ModelBrowserNavItem[];
  activeKey: string | null;
  searchQuery: string;
  canGoBack: boolean;
  focusedControlOwnsEnter: boolean;
}): ModelBrowserKeyCommand | null {
  if (hasModifierKey(event)) return null;

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const nextKey = moveModelBrowserActiveKey({ items, activeKey, key: event.key });
    return nextKey ? { kind: "move", nextKey } : null;
  }

  if (event.shiftKey) return null;

  const activeItem = activeKey ? (items.find((item) => item.key === activeKey) ?? null) : null;

  if (event.key === "Enter") {
    return focusedControlOwnsEnter || !activeItem ? null : { kind: "activate", item: activeItem };
  }

  return resolveHierarchyKeyCommand({
    key: event.key,
    view,
    activeItem,
    searchQuery,
    canGoBack,
  });
}
