import { useCallback, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import AlertTriangle from "lucide-react-native/icons/triangle-alert";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import Layers from "lucide-react-native/icons/layers";
import type { AgentProfilePickerRow } from "@/agent-profiles";
import { useIsCompactFormFactor } from "@/constants/layout";
import { IndependentScrollBoundary } from "@/components/ui/independent-scroll-boundary";
import { focusedModelBrowserControlOwnsEnter } from "@/components/model-browser-focus";
import {
  MODEL_PICKER_HEADING_HEIGHT,
  MODEL_PICKER_ROW_HEIGHT,
  ModelBrowserLoadingState,
  ModelBrowserNoProviders,
  ModelBrowserSectionHeading,
  ModelProviderGlyph,
  ModelSearchNoMatches,
  ProviderErrorEmptyState,
} from "@/components/model-browser";
import {
  CustomizeProviderButton,
  EditProfilesButton,
  ModelPickerItemRow,
  type ModelPickerActions,
} from "@/components/model-browser-panes";
import type { ModelPickerListItem } from "@/components/model-browser-panes-view";
import { groupProfilesByProviderModel } from "@/components/model-browser-view";
import {
  buildMobileProfileListItems,
  createMobileModelPageState,
  getMobileModelNavigableItems,
  projectMobileModelPage,
  reduceMobileModelPage,
  resolveMobileModelActiveKey,
  stepMobileModelActiveKey,
  type MobileModelBody,
  type MobileModelPageAction,
  type MobileModelPageInput,
  type MobileModelPageProjection,
  type MobileModelSection,
  type MobileProviderSection,
} from "@/components/mobile-model-page-view";
import { SettingsCard } from "@/components/settings";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressRow } from "@/components/ui/press-row";
import {
  FlatList as SheetFlatList,
  ScrollView as SheetScrollView,
} from "@/components/ui/scroll-view";
import {
  useInitialFlatListScroll,
  useRevealActiveFlatListRow,
} from "@/components/ui/scroll-reveal";
import { SearchField } from "@/components/ui/search-field";
import { isNative, isWeb } from "@/constants/platform";
import { hasSoftwareKeyboard, type KeyboardInputEvent } from "@/keyboard";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { settingsStyles } from "@/styles/settings";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

/**
 * The open accordion section lists its rows in a box capped at about five rows that scrolls on its
 * own. Opening another section, unfolding older models, or loading never moves the sections below
 * it, so they stay where the thumb left them.
 */
export const MOBILE_EXPANDED_PROVIDER_HEIGHT = 220;

/** Theme-free: the sheet scrollers drop a themed contentContainerStyle on web (docs/unistyles.md). */
const LIST_CONTENT = { paddingBottom: 4 };
const SHEET_LIST_CARD_LIST = { flexGrow: 0, flexShrink: 1, minHeight: 0 };
const SECTION_HEADER_HEIGHT = 44;

const ThemedAlertTriangle = withUnistyles(AlertTriangle);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedLayers = withUnistyles(Layers);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const foregroundMutedMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
// React Native Web blurs the focused input on every scroll in "on-drag" mode.
const KEYBOARD_DISMISS_MODE = isNative ? "on-drag" : "none";
const NO_PROFILES: AgentProfilePickerRow[] = [];

export { MOBILE_MODEL_PAGE_KEYBOARD_KEYS } from "@/components/mobile-model-page-view";

export interface MobileModelPage {
  projection: MobileModelPageProjection<AgentProfilePickerRow>;
  query: string;
  /** Currently keyboard-highlighted row key, if any. */
  activeKey: string | null;
  /** Changes when the search is cleared from outside the field, so the field remounts empty. */
  searchKey: number;
  setQuery: (query: string) => void;
  clearQuery: () => void;
  dispatch: (action: MobileModelPageAction) => void;
  /** Starts over from the current selection: its provider open, no search. */
  reset: () => void;
}

/** Handles ArrowUp, ArrowDown, and Enter against the current model page projection. */
export function handleMobileModelPageKeyDown(
  page: MobileModelPage,
  event: KeyboardInputEvent,
  actions: ModelPickerActions,
): boolean {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    const nextKey = stepMobileModelActiveKey(
      page.projection,
      page.activeKey,
      event.key === "ArrowDown" ? 1 : -1,
    );
    if (nextKey === null) return false;
    page.dispatch({ kind: "setActive", key: nextKey });
    return true;
  }
  if (event.key !== "Enter") return false;
  if (focusedModelBrowserControlOwnsEnter()) return false;
  const items = getMobileModelNavigableItems(page.projection);
  const targetKey =
    page.activeKey ?? (page.projection.kind === "search" ? (items[0]?.key ?? null) : null);
  const item = targetKey === null ? undefined : items.find((entry) => entry.key === targetKey);
  if (!item) return false;
  switch (item.kind) {
    case "model":
      actions.onSelect(item.row.provider, item.row.modelId);
      return true;
    case "profile":
      actions.onApplyProfile?.(item.profile.id);
      return true;
    case "fold":
      page.dispatch({ kind: "toggleFold", providerId: item.providerId, expanded: !item.expanded });
      return true;
    case "createProfile":
      actions.onEditProfiles?.();
      return true;
  }
}

export function useMobileModelPage(input: {
  providers: readonly ProviderSelectorProvider[];
  profiles?: readonly AgentProfilePickerRow[] | null;
  canCreateProfile?: boolean;
  showProfilesSection?: boolean;
  selectedProvider: string;
  selectedModel: string;
}): MobileModelPage {
  const {
    providers,
    profiles = null,
    canCreateProfile = false,
    showProfilesSection = true,
    selectedProvider,
    selectedModel,
  } = input;
  const pageInput = useMemo<MobileModelPageInput<AgentProfilePickerRow>>(
    () => ({
      providers,
      profiles,
      canCreateProfile,
      showProfilesSection,
      selectedProvider,
      selectedModel,
    }),
    [canCreateProfile, profiles, providers, selectedModel, selectedProvider, showProfilesSection],
  );
  const inputRef = useRef(pageInput);
  inputRef.current = pageInput;
  const [state, setState] = useState(() => createMobileModelPageState(pageInput));
  const [searchKey, setSearchKey] = useState(0);
  const projection = useMemo(() => projectMobileModelPage(pageInput, state), [pageInput, state]);
  const dispatch = useCallback((action: MobileModelPageAction) => {
    setState((current) => reduceMobileModelPage(current, action));
  }, []);
  const setQuery = useCallback((query: string) => dispatch({ kind: "query", query }), [dispatch]);
  const clearQuery = useCallback(() => {
    dispatch({ kind: "query", query: "" });
    setSearchKey((key) => key + 1);
  }, [dispatch]);
  const reset = useCallback(() => {
    setState(createMobileModelPageState(inputRef.current));
    setSearchKey((key) => key + 1);
  }, []);
  const activeKey = useMemo(
    () => resolveMobileModelActiveKey(projection, state.activeKey, !hasSoftwareKeyboard),
    [projection, state.activeKey],
  );
  return useMemo(
    () => ({
      projection,
      query: state.query,
      activeKey,
      searchKey,
      setQuery,
      clearQuery,
      dispatch,
      reset,
    }),
    [activeKey, clearQuery, dispatch, projection, reset, searchKey, setQuery, state.query],
  );
}

/**
 * The search that sits at the bottom of a sheet page, in reach of the thumb on touch devices.
 * Auto-focuses only when there is no software keyboard, keeping touch keyboards dismissed until
 * tapped while letting pointer/hardware-keyboard panes start typing right away.
 */
export function SheetSearchDock({
  query,
  searchKey,
  onChangeText,
  placeholder,
  autoFocus = !hasSoftwareKeyboard,
  testID,
}: {
  query: string;
  searchKey: number;
  onChangeText: (query: string) => void;
  placeholder: string;
  autoFocus?: boolean;
  testID?: string;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.dock}>
      <SearchField
        key={searchKey}
        value={query}
        onChangeText={onChangeText}
        placeholder={placeholder}
        clearAccessibilityLabel={t("providerCatalog.clearSearch")}
        fullWidth
        variant="card"
        autoFocus={autoFocus}
        testID={testID}
        clearTestID={testID ? `${testID}-clear` : undefined}
      />
    </View>
  );
}

export interface MobileModelPageViewProps {
  page: MobileModelPage;
  /** Keep this object stable across renders; the list re-renders its rows when it changes. */
  actions: ModelPickerActions;
  selectedProvider: string;
  selectedModel: string;
  serverId: string | null;
  /** Profiles whose model a row names, for the row's profile action. */
  profiles?: readonly AgentProfilePickerRow[] | null;
  activeProfileId?: string | null;
}

type SearchEntry =
  | { kind: "heading"; key: string; title: string }
  | { kind: "item"; key: string; item: ModelPickerListItem<AgentProfilePickerRow> };

/** The compact model picker's body; its search is a `SheetSearchDock` in the sheet's footer. */
export function MobileModelPageView({
  page,
  selectedProvider,
  selectedModel,
  serverId,
  profiles,
  activeProfileId = null,
  actions,
}: MobileModelPageViewProps) {
  const { t } = useTranslation();
  const { projection, dispatch } = page;
  const profiledLookup = useMemo(
    () => groupProfilesByProviderModel(profiles ?? NO_PROFILES),
    [profiles],
  );
  const handleToggleFold = useCallback(
    (item: Extract<ModelPickerListItem, { kind: "fold" }>) =>
      dispatch({ kind: "toggleFold", providerId: item.providerId, expanded: !item.expanded }),
    [dispatch],
  );
  const handleActivate = useCallback(
    (key: string) => dispatch({ kind: "setActive", key }),
    [dispatch],
  );
  const renderItem = useCallback(
    ({ item }: { item: ModelPickerListItem<AgentProfilePickerRow> }) => (
      <ModelPickerItemRow
        item={item}
        active={item.key === page.activeKey}
        selected={
          (item.kind === "model" &&
            item.row.provider === selectedProvider &&
            item.row.modelId === selectedModel) ||
          (item.kind === "profile" &&
            activeProfileId !== null &&
            item.profile.id === activeProfileId)
        }
        inSearch={projection.kind === "search"}
        serverId={serverId}
        profiledLookup={profiledLookup}
        onToggleFold={handleToggleFold}
        onActivate={handleActivate}
        actions={actions}
      />
    ),
    [
      actions,
      activeProfileId,
      handleActivate,
      handleToggleFold,
      page.activeKey,
      profiledLookup,
      projection.kind,
      selectedModel,
      selectedProvider,
      serverId,
    ],
  );
  const searchEntries = useMemo<SearchEntry[]>(() => {
    if (projection.kind !== "search") return [];
    const toEntry = (item: ModelPickerListItem<AgentProfilePickerRow>): SearchEntry => ({
      kind: "item",
      key: item.key,
      item,
    });
    const entries: SearchEntry[] = [];
    if (projection.profiles.length > 0) {
      entries.push({
        kind: "heading",
        key: "heading:profiles",
        title: t("modelSelector.profiles"),
      });
      entries.push(...projection.profiles.map(toEntry));
      if (projection.models.length > 0) {
        entries.push({
          kind: "heading",
          key: "heading:models",
          title: t("modelSelector.models"),
        });
      }
    }
    entries.push(...projection.models.map(toEntry));
    return entries;
  }, [projection, t]);
  const searchListRef = useRef<FlatList<SearchEntry>>(null);
  const searchEntryLayout = useMemo(() => computeSearchEntryLayout(searchEntries), [searchEntries]);
  const getSearchItemLayout = useCallback(
    (_data: ArrayLike<SearchEntry> | null | undefined, index: number) => ({
      length: searchEntryLayout.lengths[index] ?? MODEL_PICKER_ROW_HEIGHT,
      offset: searchEntryLayout.offsets[index] ?? index * MODEL_PICKER_ROW_HEIGHT,
      index,
    }),
    [searchEntryLayout],
  );
  const activeSearchTarget = useMemo(() => {
    if (projection.kind !== "search" || page.activeKey === null) return null;
    const index = searchEntries.findIndex(
      (entry) => entry.kind === "item" && entry.item.key === page.activeKey,
    );
    if (index < 0) return null;
    const firstItem = searchEntries.findIndex((entry) => entry.kind === "item");
    return index === firstItem ? ("top" as const) : index;
  }, [page.activeKey, projection.kind, searchEntries]);
  const searchReveal = useRevealActiveFlatListRow({
    listRef: searchListRef,
    itemCount: searchEntries.length,
    activeIndex: activeSearchTarget,
    listKey: page.query,
  });
  const renderSearchEntry = useCallback(
    ({ item }: { item: SearchEntry }) =>
      item.kind === "heading" ? (
        <ModelBrowserSectionHeading title={item.title} />
      ) : (
        renderItem({ item: item.item })
      ),
    [renderItem],
  );
  const singleProviderSection =
    projection.kind === "browse" && !projection.showSectionHeaders
      ? projection.sections[0]
      : undefined;
  const singleProviderHeader = useMemo(
    () =>
      singleProviderSection?.kind === "provider" ? (
        <ProviderSectionHeader
          section={singleProviderSection}
          serverId={serverId}
          collapsible={false}
        />
      ) : undefined,
    [serverId, singleProviderSection],
  );

  if (projection.kind === "noProviders") {
    return (
      <View style={styles.page}>
        <ModelBrowserNoProviders />
      </View>
    );
  }
  if (projection.kind === "noMatches") {
    return (
      <View style={styles.page}>
        <ModelSearchNoMatches query={projection.query} />
      </View>
    );
  }
  if (projection.kind === "search") {
    return (
      <SheetListCard>
        <SheetFlatList
          ref={searchListRef}
          data={searchEntries}
          extraData={page.activeKey}
          renderItem={renderSearchEntry}
          keyExtractor={getSearchEntryKey}
          getItemLayout={getSearchItemLayout}
          style={SHEET_LIST_CARD_LIST}
          contentContainerStyle={LIST_CONTENT}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={KEYBOARD_DISMISS_MODE}
          showsVerticalScrollIndicator={false}
          viewabilityConfig={searchReveal.viewabilityConfig}
          onViewableItemsChanged={searchReveal.onViewableItemsChanged}
          onScrollToIndexFailed={searchReveal.onScrollToIndexFailed}
          onContentSizeChange={searchReveal.onContentSizeChange}
          onLayout={searchReveal.onLayout}
          testID="mobile-model-search-results"
        />
      </SheetListCard>
    );
  }
  if (!projection.showSectionHeaders) {
    return (
      <SheetListCard header={singleProviderHeader} testID="mobile-model-page">
        {projection.body ? (
          <SectionBody
            body={projection.body}
            selectedIndex={projection.selectedIndex}
            activeKey={page.activeKey}
            renderItem={renderItem}
            fill
            onRetryProvider={actions.onRetryProvider}
            isRetryingProvider={actions.isRetryingProvider}
          />
        ) : null}
      </SheetListCard>
    );
  }
  return (
    <SheetScrollView
      style={styles.page}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={KEYBOARD_DISMISS_MODE}
      showsVerticalScrollIndicator={false}
      testID="mobile-model-page"
    >
      {/* Themed insets sit on a View: the sheet scroller drops a themed contentContainerStyle on web. */}
      <View style={styles.sections}>
        {projection.sections.map((section) => (
          <AccordionSectionCard
            key={section.key}
            section={section}
            body={section.expanded ? projection.body : null}
            selectedIndex={section.expanded ? projection.selectedIndex : null}
            activeKey={section.expanded ? page.activeKey : null}
            serverId={serverId}
            actions={actions}
            renderItem={renderItem}
            onToggle={dispatch}
          />
        ))}
      </View>
    </SheetScrollView>
  );
}

/**
 * The collapsible Profiles card extracted onto Agent settings Home, using the same header and
 * scrollable list as the Model accordion.
 */
export function CollapsibleProfilesCard({
  profiles,
  activeProfileId = null,
  activeProfileName = null,
  expanded,
  onToggle,
  serverId,
  onApplyProfile,
  onEditProfiles,
}: {
  profiles: readonly AgentProfilePickerRow[];
  activeProfileId?: string | null;
  activeProfileName?: string | null;
  expanded: boolean;
  onToggle: () => void;
  serverId: string | null;
  onApplyProfile?: (profileId: string) => void;
  onEditProfiles?: () => void;
}) {
  const { t } = useTranslation();
  const items = useMemo(
    () => buildMobileProfileListItems(profiles, Boolean(onEditProfiles)),
    [onEditProfiles, profiles],
  );
  const actions = useMemo<ModelPickerActions>(
    () => ({
      onSelect: noop,
      onApplyProfile,
      onEditProfiles,
      isRetryingProvider: false,
    }),
    [onApplyProfile, onEditProfiles],
  );
  const emptyLookup = useMemo(() => new Map<string, AgentProfilePickerRow[]>(), []);
  const renderItem = useCallback(
    ({ item }: { item: ModelPickerListItem<AgentProfilePickerRow> }) => (
      <ModelPickerItemRow
        item={item}
        active={false}
        selected={
          item.kind === "profile" && activeProfileId !== null && item.profile.id === activeProfileId
        }
        inSearch={false}
        serverId={serverId}
        profiledLookup={emptyLookup}
        onToggleFold={noop}
        onActivate={noop}
        actions={actions}
      />
    ),
    [actions, activeProfileId, emptyLookup, serverId],
  );
  const leading = useMemo(
    () => <ThemedLayers size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} />,
    [],
  );
  const resolvedCollapsedName = useMemo(() => {
    if (activeProfileName) return activeProfileName;
    if (!activeProfileId) return null;
    return profiles.find((profile) => profile.id === activeProfileId)?.name ?? null;
  }, [activeProfileId, activeProfileName, profiles]);
  const action = useMemo(
    () => (expanded && onEditProfiles ? <EditProfilesButton onPress={onEditProfiles} /> : null),
    [expanded, onEditProfiles],
  );
  const status = useMemo(() => {
    if (expanded || !resolvedCollapsedName) return null;
    return (
      <Text
        style={styles.collapsedProfileSummary}
        numberOfLines={1}
        testID="agent-controls-profiles-active"
      >
        {resolvedCollapsedName}
      </Text>
    );
  }, [expanded, resolvedCollapsedName]);
  const viewportHeight = computeBoundedListHeight(items.length);

  return (
    <SettingsCard testID="agent-controls-profiles-card">
      <CollapsibleSectionHeader
        leading={leading}
        title={t("modelSelector.profiles")}
        expanded={expanded}
        action={action}
        status={status}
        onToggle={onToggle}
        testID="agent-controls-profiles"
      />
      {expanded && items.length > 0 ? (
        <IndependentScrollBoundary>
          <SectionItemList
            items={items}
            selectedIndex={null}
            renderItem={renderItem}
            fill={false}
            viewportHeight={viewportHeight}
            testID="agent-controls-profiles-list"
          />
        </IndependentScrollBoundary>
      ) : null}
    </SettingsCard>
  );
}

function AccordionSectionCard({
  section,
  body,
  selectedIndex,
  activeKey,
  serverId,
  actions,
  renderItem,
  onToggle,
}: {
  section: MobileModelSection;
  body: MobileModelBody<AgentProfilePickerRow> | null;
  selectedIndex: number | null;
  activeKey: string | null;
  serverId: string | null;
  actions: ModelPickerActions;
  renderItem: ModelItemRenderer;
  onToggle: (action: MobileModelPageAction) => void;
}) {
  const handleToggle = useCallback(
    () => onToggle({ kind: "toggleSection", key: section.key }),
    [onToggle, section.key],
  );
  return (
    <SettingsCard>
      {section.kind === "profiles" ? (
        <ProfilesSectionHeader
          expanded={section.expanded}
          onEditProfiles={actions.onEditProfiles}
          onToggle={handleToggle}
        />
      ) : (
        <ProviderSectionHeader
          section={section}
          serverId={serverId}
          collapsible
          onToggle={handleToggle}
        />
      )}
      {section.expanded && body ? (
        <SectionBody
          body={body}
          selectedIndex={selectedIndex}
          activeKey={activeKey}
          renderItem={renderItem}
          fill={false}
          onRetryProvider={actions.onRetryProvider}
          isRetryingProvider={actions.isRetryingProvider}
        />
      ) : null}
    </SettingsCard>
  );
}

/**
 * An inset card holding one sheet list, on the same rail as the browse sections' cards. It grows
 * with the list, then the list scrolls inside it while its optional header stays fixed.
 */
function SheetListCard({
  header,
  children,
  testID,
}: {
  header?: ReactNode;
  children: ReactNode;
  testID?: string;
}) {
  return (
    <View style={styles.listCardPage} testID={testID}>
      <View style={[settingsStyles.card, styles.listCard]}>
        {header ? <View style={styles.listCardHeader}>{header}</View> : null}
        <View style={[header ? settingsStyles.rowBorder : undefined, styles.listCardBody]}>
          {children}
        </View>
      </View>
    </View>
  );
}

function noop() {}

function getItemKey(item: ModelPickerListItem<AgentProfilePickerRow>): string {
  return item.key;
}

function getSearchEntryKey(entry: SearchEntry): string {
  return entry.key;
}

function computeSearchEntryLayout(entries: readonly SearchEntry[]): {
  lengths: number[];
  offsets: number[];
} {
  const lengths: number[] = [];
  const offsets: number[] = [];
  let offset = 0;
  for (const entry of entries) {
    const length = entry.kind === "heading" ? MODEL_PICKER_HEADING_HEIGHT : MODEL_PICKER_ROW_HEIGHT;
    lengths.push(length);
    offsets.push(offset);
    offset += length;
  }
  return { lengths, offsets };
}

function computeBoundedListHeight(itemCount: number): number {
  return Math.min(
    Math.max(itemCount, 1) * MODEL_PICKER_ROW_HEIGHT + LIST_CONTENT.paddingBottom,
    MOBILE_EXPANDED_PROVIDER_HEIGHT,
  );
}

/**
 * One header component shared across collapsed and expanded states so toggling never shifts the
 * icon, label, or chevron.
 */
function CollapsibleSectionHeader({
  leading,
  title,
  expanded,
  action,
  status,
  onToggle,
  testID,
}: {
  leading: ReactNode;
  title: string;
  expanded: boolean;
  /** A control before the chevron; it takes its own presses. */
  action?: ReactNode;
  /** A passive mark before the chevron, such as a spinner. */
  status?: ReactNode;
  onToggle?: () => void;
  testID: string;
}) {
  const isCompact = useIsCompactFormFactor();
  const accessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const webExpandedProps = useMemo(
    () => (isWeb ? ({ "aria-expanded": expanded } as const) : null),
    [expanded],
  );
  const sectionHeaderStyle = [
    styles.sectionHeader,
    isCompact ? styles.sectionHeaderCompact : styles.sectionHeaderWide,
  ];
  const content = (
    <>
      <View style={styles.glyph}>{leading}</View>
      <Text style={styles.sectionTitle} numberOfLines={1} testID={onToggle ? undefined : testID}>
        {title}
      </Text>
    </>
  );
  if (!onToggle) {
    return (
      <View style={sectionHeaderStyle}>
        <View style={styles.sectionContent}>{content}</View>
        {action}
        {status}
      </View>
    );
  }
  return (
    <PressRow
      {...webExpandedProps}
      style={sectionHeaderStyle}
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={title}
      accessibilityState={accessibilityState}
      highlightStyle={styles.sectionHeaderPressed}
      pressTestID={testID}
      contentStyle={styles.sectionContent}
      actions={action}
      trailing={
        <>
          {status}
          <View style={[styles.chevronSlot, expanded && styles.chevronExpanded]}>
            <ThemedChevronDown size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} />
          </View>
        </>
      }
      trailingStyle={styles.sectionTrailing}
    >
      {content}
    </PressRow>
  );
}

function ProfilesSectionHeader({
  expanded,
  onEditProfiles,
  onToggle,
}: {
  expanded: boolean;
  onEditProfiles?: () => void;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const leading = useMemo(
    () => <ThemedLayers size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} />,
    [],
  );
  const action = useMemo(
    () => (expanded && onEditProfiles ? <EditProfilesButton onPress={onEditProfiles} /> : null),
    [expanded, onEditProfiles],
  );
  return (
    <CollapsibleSectionHeader
      leading={leading}
      title={t("modelSelector.profiles")}
      expanded={expanded}
      action={action}
      onToggle={onToggle}
      testID={expanded ? "model-profiles-section" : "model-picker-rail-profiles"}
    />
  );
}

function ProviderSectionHeader({
  section,
  serverId,
  collapsible,
  onToggle,
}: {
  section: MobileProviderSection;
  serverId: string | null;
  collapsible: boolean;
  onToggle?: () => void;
}) {
  const leading = useMemo(
    () => (
      <ModelProviderGlyph provider={section.providerId} serverId={serverId} size={ICON_SIZE.sm} />
    ),
    [section.providerId, serverId],
  );
  const action = useMemo(
    () =>
      section.expanded && serverId ? (
        <CustomizeProviderButton
          serverId={serverId}
          providerId={section.providerId}
          providerLabel={section.label}
        />
      ) : null,
    [section.expanded, section.label, section.providerId, serverId],
  );
  const status = useMemo(() => {
    if (section.expanded) return null;
    if (section.status === "loading") {
      return (
        <View style={styles.spinner}>
          <ThemedLoadingSpinner size="small" uniProps={foregroundMutedMapping} />
        </View>
      );
    }
    if (section.status === "error") {
      return <ThemedAlertTriangle size={ICON_SIZE.sm} uniProps={foregroundMutedMapping} />;
    }
    return null;
  }, [section.expanded, section.status]);

  return (
    <CollapsibleSectionHeader
      leading={leading}
      title={section.label}
      expanded={section.expanded}
      action={action}
      status={status}
      onToggle={collapsible ? onToggle : undefined}
      testID={
        section.expanded
          ? `model-provider-section-${section.providerId}`
          : `model-provider-${section.providerId}`
      }
    />
  );
}

type ModelItemRenderer = ({
  item,
}: {
  item: ModelPickerListItem<AgentProfilePickerRow>;
}) => ReactElement;

function SectionBody({
  body,
  selectedIndex,
  activeKey,
  renderItem,
  fill,
  onRetryProvider,
  isRetryingProvider,
}: {
  body: MobileModelBody<AgentProfilePickerRow>;
  selectedIndex: number | null;
  activeKey: string | null;
  renderItem: ModelItemRenderer;
  /** A lone provider's list fills the page; an open section keeps its fixed height. */
  fill: boolean;
  onRetryProvider: ModelPickerActions["onRetryProvider"];
  isRetryingProvider: boolean;
}) {
  const frameStyle = fill ? styles.fillState : styles.fixedViewport;
  if (body.kind === "providerLoading") {
    return (
      <View style={[frameStyle, styles.centered]}>
        <ModelBrowserLoadingState />
      </View>
    );
  }
  if (body.kind === "providerError") {
    return (
      <View style={[frameStyle, styles.centered]}>
        <ProviderErrorEmptyState
          providerId={body.providerId}
          message={body.message}
          onRetryProvider={onRetryProvider}
          isRetryingProvider={isRetryingProvider}
        />
      </View>
    );
  }
  const listKey = body.kind === "profiles" ? "profiles" : body.providerId;
  const viewportHeight =
    body.kind === "profiles"
      ? computeBoundedListHeight(body.items.length)
      : MOBILE_EXPANDED_PROVIDER_HEIGHT;
  const list = (
    <SectionItemList
      // Each section is a new list, which opens directly at its top or at the selected model.
      key={listKey}
      listKey={listKey}
      items={body.items}
      selectedIndex={selectedIndex}
      activeKey={activeKey}
      renderItem={renderItem}
      fill={fill}
      viewportHeight={viewportHeight}
    />
  );
  // The lone provider's list is the page's only scroller; a fixed box scrolls inside the page's.
  return fill ? list : <IndependentScrollBoundary>{list}</IndependentScrollBoundary>;
}

function getModelItemLayout(
  _data: ArrayLike<ModelPickerListItem<AgentProfilePickerRow>> | null | undefined,
  index: number,
) {
  return {
    length: MODEL_PICKER_ROW_HEIGHT,
    offset: index * MODEL_PICKER_ROW_HEIGHT,
    index,
  };
}

function modelItemOffset(index: number): number {
  return index * MODEL_PICKER_ROW_HEIGHT;
}

/** Opens with the selected model already in view via `getItemLayout` + `initialScrollIndex`. */
function SectionItemList({
  listKey,
  items,
  selectedIndex,
  activeKey = null,
  renderItem,
  fill,
  viewportHeight,
  testID = "compact-model-list",
}: {
  listKey?: string;
  items: ModelPickerListItem<AgentProfilePickerRow>[];
  selectedIndex: number | null;
  activeKey?: string | null;
  renderItem: ModelItemRenderer;
  fill: boolean;
  viewportHeight: number;
  testID?: string;
}) {
  const listRef = useRef<FlatList<ModelPickerListItem<AgentProfilePickerRow>>>(null);
  const { initialScrollIndex, contentOffset, initialVisibleRange } = useInitialFlatListScroll({
    listRef,
    selectedIndex,
    itemCount: items.length,
    visibleCount: Math.max(1, Math.floor(viewportHeight / MODEL_PICKER_ROW_HEIGHT)),
    offsetForIndex: modelItemOffset,
  });
  const activeIndex = useMemo(() => {
    if (activeKey === null) return null;
    const index = items.findIndex((item) => item.key === activeKey);
    return index >= 0 ? index : null;
  }, [activeKey, items]);
  const reveal = useRevealActiveFlatListRow({
    listRef,
    itemCount: items.length,
    activeIndex,
    initialVisibleRange,
    listKey,
  });

  const boxStyle = useMemo(() => {
    if (fill) return SHEET_LIST_CARD_LIST;
    if (viewportHeight === MOBILE_EXPANDED_PROVIDER_HEIGHT) return styles.fixedViewport;
    return [styles.boundedViewport, inlineUnistylesStyle({ height: viewportHeight })];
  }, [fill, viewportHeight]);

  // A lone provider's list is the sheet's own scroller, so it must integrate with the bottom sheet
  // gesture handler (SheetFlatList); an accordion list scrolls independently inside SheetScrollView.
  const ListComponent = fill ? SheetFlatList : FlatList;

  return (
    <ListComponent
      ref={listRef}
      data={items}
      extraData={activeKey}
      renderItem={renderItem}
      keyExtractor={getItemKey}
      getItemLayout={getModelItemLayout}
      initialScrollIndex={initialScrollIndex}
      contentOffset={contentOffset}
      style={boxStyle}
      contentContainerStyle={LIST_CONTENT}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={KEYBOARD_DISMISS_MODE}
      showsVerticalScrollIndicator
      nestedScrollEnabled={!fill}
      viewabilityConfig={reveal.viewabilityConfig}
      onViewableItemsChanged={reveal.onViewableItemsChanged}
      onScrollToIndexFailed={reveal.onScrollToIndexFailed}
      onContentSizeChange={reveal.onContentSizeChange}
      onLayout={reveal.onLayout}
      testID={testID}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  page: {
    flex: 1,
    minHeight: 0,
  },
  listCardPage: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[2],
  },
  listCard: {
    flexShrink: 1,
    minHeight: 0,
  },
  listCardHeader: {
    flexShrink: 0,
  },
  listCardBody: {
    flexShrink: 1,
    minHeight: 0,
  },
  fillState: {
    minHeight: MOBILE_EXPANDED_PROVIDER_HEIGHT,
  },
  sections: {
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[2],
    paddingBottom: theme.spacing[4],
    gap: theme.spacing[2],
  },
  sectionHeader: {
    height: SECTION_HEADER_HEIGHT,
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  // Matches ModelBrowserRow's leading/trailing rail so icons and chevrons line up cleanly.
  sectionHeaderCompact: {
    paddingHorizontal: theme.spacing[4],
  },
  sectionHeaderWide: {
    paddingHorizontal: theme.spacing[3],
  },
  sectionHeaderPressed: {
    backgroundColor: theme.colors.surface2,
  },
  glyph: {
    width: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  // Takes the free space, so the action and the chevron end the header.
  sectionContent: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  sectionTitle: {
    flexShrink: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foreground,
  },
  sectionTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  collapsedProfileSummary: {
    maxWidth: 160,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundMuted,
  },
  // Optical: matches SettingsRowHeader's chevron overhang so the glyph sits on the trailing rail.
  chevronSlot: {
    width: ICON_SIZE.sm,
    height: ICON_SIZE.sm,
    marginRight: -theme.spacing[1],
    alignItems: "center",
    justifyContent: "center",
  },
  chevronExpanded: {
    transform: [{ rotate: "180deg" }],
  },
  spinner: {
    transform: [{ scale: 0.7 }],
  },
  fixedViewport: {
    height: MOBILE_EXPANDED_PROVIDER_HEIGHT,
    flexGrow: 0,
  },
  boundedViewport: {
    flexGrow: 0,
  },
  centered: {
    alignItems: "center",
    justifyContent: "center",
  },
  dock: {
    flex: 1,
    flexDirection: "row",
  },
  searchFooter: {
    // Matches the card inset (`styles.sections` / `styles.listCardPage`) so the search box shares
    // its outer left and right rails with the provider cards above it.
    paddingHorizontal: theme.spacing[4],
  },
}));

/** Read at render time rather than module scope (docs/unistyles.md). */
export function getSheetSearchFooterStyle() {
  return styles.searchFooter;
}
