import {
  MODEL_PICKER_PROFILES_RAIL_KEY,
  orderProvidersForPicker,
  projectModelPicker,
  type ModelPickerInput,
  type ModelPickerListItem,
  type ModelPickerPane,
  type ModelPickerState,
} from "@/components/model-browser-panes-view";
import {
  MODEL_BROWSER_CREATE_PROFILE_KEY,
  modelBrowserProfileKey,
  type NavigableProfileRow,
} from "@/components/model-browser-view";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";

/**
 * The compact model picker: optional Profiles section and one section per provider, stacked as an
 * accordion. At most one section is open at a time, and tapping the open section collapses it so
 * every group can sit closed. A query replaces the accordion with ranked results across profiles
 * and every provider, folded models included.
 *
 * It delegates model folding, ordering, and search to the desktop picker's projection so both form
 * factors behave identically.
 */

export const MOBILE_MODEL_PAGE_KEYBOARD_KEYS = ["ArrowDown", "ArrowUp", "Enter"] as const;

export interface MobileModelPageInput<TProfile extends NavigableProfileRow = NavigableProfileRow> {
  providers: readonly ProviderSelectorProvider[];
  /** `null` when the surface offers no profiles. */
  profiles: readonly TProfile[] | null;
  canCreateProfile: boolean;
  /** False when Profiles is rendered outside this page (for example on Agent settings Home). */
  showProfilesSection?: boolean;
  selectedProvider: string;
  selectedModel: string;
}

export interface MobileModelPageState {
  query: string;
  /** The open section (`MODEL_PICKER_PROFILES_RAIL_KEY` or a provider id), or `null` when all are collapsed. */
  expandedKey: string | null;
  /** Folds the user opened or closed, by provider. Others follow the partition's default. */
  foldOverrides: Readonly<Record<string, boolean>>;
  /** Keyboard-highlighted row key, or `null` when following the default. */
  activeKey: string | null;
}

export type MobileModelPageAction =
  | { kind: "query"; query: string }
  | { kind: "toggleSection"; key: string }
  | { kind: "toggleFold"; providerId: string; expanded: boolean }
  | { kind: "setActive"; key: string | null };

export interface MobileProfilesSection {
  kind: "profiles";
  key: typeof MODEL_PICKER_PROFILES_RAIL_KEY;
  expanded: boolean;
}

export interface MobileProviderSection {
  kind: "provider";
  key: string;
  providerId: string;
  label: string;
  status: "ready" | "loading" | "error";
  expanded: boolean;
}

export type MobileModelSection = MobileProfilesSection | MobileProviderSection;

export type MobileModelBody<TProfile extends NavigableProfileRow = NavigableProfileRow> = Extract<
  ModelPickerPane<TProfile>,
  { kind: "profiles" | "provider" | "providerLoading" | "providerError" }
>;

export type MobileModelPageProjection<TProfile extends NavigableProfileRow = NavigableProfileRow> =
  | {
      kind: "browse";
      sections: MobileModelSection[];
      /** False for a lone provider without a Profiles section: its models fill the page. */
      showSectionHeaders: boolean;
      /** What the open section lists, or `null` when every section is collapsed. */
      body: MobileModelBody<TProfile> | null;
      /** The selected model's row in the open list, which opens already in view. */
      selectedIndex: number | null;
    }
  | {
      kind: "search";
      profiles: ModelPickerListItem<TProfile>[];
      models: ModelPickerListItem<TProfile>[];
      items: ModelPickerListItem<TProfile>[];
    }
  | { kind: "noMatches"; query: string }
  /** The host lists no providers, which is also the state before its first provider snapshot. */
  | { kind: "noProviders" };

export function createMobileModelPageState<TProfile extends NavigableProfileRow>(
  input: MobileModelPageInput<TProfile>,
): MobileModelPageState {
  return {
    query: "",
    expandedKey: resolveInitialExpandedKey(input),
    foldOverrides: {},
    activeKey: null,
  };
}

export function reduceMobileModelPage(
  state: MobileModelPageState,
  action: MobileModelPageAction,
): MobileModelPageState {
  switch (action.kind) {
    case "query":
      return { ...state, query: action.query, activeKey: null };
    case "toggleSection":
      return {
        ...state,
        expandedKey: state.expandedKey === action.key ? null : action.key,
        activeKey: null,
      };
    case "toggleFold":
      return {
        ...state,
        foldOverrides: { ...state.foldOverrides, [action.providerId]: action.expanded },
      };
    case "setActive":
      return state.activeKey === action.key ? state : { ...state, activeKey: action.key };
  }
}

/** The flat list of keyboard-navigable rows visible in the current projection. */
export function getMobileModelNavigableItems<TProfile extends NavigableProfileRow>(
  projection: MobileModelPageProjection<TProfile>,
): readonly ModelPickerListItem<TProfile>[] {
  if (projection.kind === "search") return projection.items;
  if (
    projection.kind === "browse" &&
    (projection.body?.kind === "provider" || projection.body?.kind === "profiles")
  ) {
    return projection.body.items;
  }
  return [];
}

/**
 * Resolves the highlighted row key for keyboard navigation. In search mode on pointer/keyboard
 * devices (`autoHighlightSearch`), defaults to the top result so Enter selects immediately.
 */
export function resolveMobileModelActiveKey<TProfile extends NavigableProfileRow>(
  projection: MobileModelPageProjection<TProfile>,
  requestedKey: string | null,
  autoHighlightSearch: boolean,
): string | null {
  const items = getMobileModelNavigableItems(projection);
  if (items.length === 0) return null;
  if (requestedKey !== null && items.some((item) => item.key === requestedKey)) {
    return requestedKey;
  }
  if (projection.kind === "search" && autoHighlightSearch) {
    return items[0]?.key ?? null;
  }
  return null;
}

/** Moves the active row by one step (`1` down, `-1` up), wrapping around the visible list. */
export function stepMobileModelActiveKey<TProfile extends NavigableProfileRow>(
  projection: MobileModelPageProjection<TProfile>,
  currentKey: string | null,
  direction: 1 | -1,
): string | null {
  const items = getMobileModelNavigableItems(projection);
  if (items.length === 0) return null;
  const currentIndex =
    currentKey === null ? -1 : items.findIndex((item) => item.key === currentKey);
  if (currentIndex < 0) {
    if (projection.kind === "browse" && projection.selectedIndex !== null) {
      const next = (projection.selectedIndex + direction + items.length) % items.length;
      return items[next]?.key ?? null;
    }
    return (direction > 0 ? items[0] : items[items.length - 1])?.key ?? null;
  }
  const nextIndex = (currentIndex + direction + items.length) % items.length;
  return items[nextIndex]?.key ?? null;
}

export function buildMobileProfileListItems<TProfile extends NavigableProfileRow>(
  profiles: readonly TProfile[],
  canCreateProfile: boolean,
): ModelPickerListItem<TProfile>[] {
  if (profiles.length === 0) {
    return canCreateProfile
      ? [{ kind: "createProfile", key: MODEL_BROWSER_CREATE_PROFILE_KEY }]
      : [];
  }
  return profiles.map((profile) => ({
    kind: "profile",
    key: modelBrowserProfileKey(profile.id),
    profile,
  }));
}

export function projectMobileModelPage<TProfile extends NavigableProfileRow>(
  input: MobileModelPageInput<TProfile>,
  state: MobileModelPageState,
): MobileModelPageProjection<TProfile> {
  if (input.providers.length === 0) return { kind: "noProviders" };
  if (state.query.trim().length > 0) {
    const picker = projectModelPicker<TProfile>(toPickerInput(input), toPickerState(state));
    if (picker.pane.kind === "noMatches") return { kind: "noMatches", query: picker.pane.query };
    if (picker.pane.kind === "search") {
      return {
        kind: "search",
        profiles: picker.pane.profiles,
        models: picker.pane.models,
        items: picker.pane.items,
      };
    }
  }

  const sections = buildSections(input);
  const showSectionHeaders = sections.length > 1;
  const expandedKey = resolveExpandedKey(sections, state.expandedKey, showSectionHeaders);
  for (const section of sections) {
    section.expanded = section.key === expandedKey;
  }
  const body = expandedKey === null ? null : buildSectionBody(input, state, expandedKey);
  return {
    kind: "browse",
    sections,
    showSectionHeaders,
    body,
    selectedIndex: body ? findSelectedIndex(body, input) : null,
  };
}

function resolveInitialExpandedKey<TProfile extends NavigableProfileRow>(
  input: MobileModelPageInput<TProfile>,
): string {
  const selected = input.providers.find((provider) => provider.id === input.selectedProvider);
  if (selected) return selected.id;
  if (input.showProfilesSection !== false && (input.profiles?.length ?? 0) > 0) {
    return MODEL_PICKER_PROFILES_RAIL_KEY;
  }
  const ready = input.providers.find((provider) => provider.modelSelection.kind === "models");
  return (ready ?? input.providers[0])?.id ?? MODEL_PICKER_PROFILES_RAIL_KEY;
}

function buildSections<TProfile extends NavigableProfileRow>(
  input: MobileModelPageInput<TProfile>,
): MobileModelSection[] {
  const ordered: MobileModelSection[] = orderProvidersForPicker(input.providers).ordered.map(
    (provider) => toProviderSection(provider),
  );
  if (input.showProfilesSection !== false && input.profiles !== null) {
    ordered.unshift({
      kind: "profiles",
      key: MODEL_PICKER_PROFILES_RAIL_KEY,
      expanded: false,
    });
  }
  return ordered;
}

function resolveExpandedKey(
  sections: readonly MobileModelSection[],
  requestedKey: string | null,
  showSectionHeaders: boolean,
): string | null {
  if (showSectionHeaders && requestedKey === null) return null;
  if (requestedKey !== null && sections.some((section) => section.key === requestedKey)) {
    return requestedKey;
  }
  return sections[0]?.key ?? null;
}

function buildSectionBody<TProfile extends NavigableProfileRow>(
  input: MobileModelPageInput<TProfile>,
  state: MobileModelPageState,
  expandedKey: string,
): MobileModelBody<TProfile> | null {
  if (expandedKey === MODEL_PICKER_PROFILES_RAIL_KEY) {
    return {
      kind: "profiles",
      items: buildMobileProfileListItems(input.profiles ?? [], input.canCreateProfile),
    };
  }
  const provider = input.providers.find((entry) => entry.id === expandedKey);
  if (!provider) return null;
  // Pass only the expanded provider with profiles omitted so the shared picker projects that
  // provider's own models, fold, loading, or error state cleanly.
  const picker = projectModelPicker<TProfile>(
    {
      providers: [provider],
      profiles: null,
      canCreateProfile: false,
      selectedProvider: input.selectedProvider,
      selectedModel: input.selectedModel,
    },
    {
      query: "",
      railKey: provider.id,
      focus: "list",
      activeKey: null,
      foldOverrides: state.foldOverrides,
    },
  );
  if (picker.pane.kind === "search" || picker.pane.kind === "noMatches") return null;
  return picker.pane;
}

function findSelectedIndex<TProfile extends NavigableProfileRow>(
  body: MobileModelBody<TProfile>,
  input: MobileModelPageInput<TProfile>,
): number | null {
  if (body.kind !== "provider" || body.providerId !== input.selectedProvider) return null;
  const index = body.items.findIndex(
    (item) => item.kind === "model" && item.row.modelId === input.selectedModel,
  );
  return index >= 0 ? index : null;
}

function toPickerInput<TProfile extends NavigableProfileRow>(
  input: MobileModelPageInput<TProfile>,
): ModelPickerInput<TProfile> {
  return {
    providers: input.providers,
    profiles: input.profiles,
    canCreateProfile: input.canCreateProfile,
    selectedProvider: input.selectedProvider,
    selectedModel: input.selectedModel,
  };
}

function toPickerState(state: MobileModelPageState): ModelPickerState {
  return {
    query: state.query,
    railKey: state.expandedKey ?? "",
    focus: "list",
    activeKey: null,
    foldOverrides: state.foldOverrides,
  };
}

function toProviderSection(provider: ProviderSelectorProvider): MobileProviderSection {
  const selection = provider.modelSelection;
  let status: MobileProviderSection["status"] = "ready";
  if (selection.kind === "loading") status = "loading";
  else if (selection.kind === "error") status = "error";
  return {
    kind: "provider",
    key: provider.id,
    providerId: provider.id,
    label: provider.label,
    status,
    expanded: false,
  };
}
