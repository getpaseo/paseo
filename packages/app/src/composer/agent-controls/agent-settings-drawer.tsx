import { useCallback, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentProfile, AgentProfilePicker, AgentProfileSeed } from "@/agent-profiles";
import {
  AdaptiveModalSheet,
  type SheetHeader,
  type SheetKeyboard,
} from "@/components/adaptive-modal-sheet";
import { ModelProviderGlyph } from "@/components/model-browser";
import type { ModelPickerActions } from "@/components/model-browser-panes";
import {
  CollapsibleProfilesCard,
  getSheetSearchFooterStyle,
  handleMobileModelPageKeyDown,
  MobileModelPageView,
  SheetSearchDock,
  useMobileModelPage,
} from "@/components/mobile-model-page";
import { MOBILE_MODEL_PAGE_KEYBOARD_KEYS } from "@/components/mobile-model-page-view";
import { SettingsCard, SettingsDetailRow } from "@/components/settings";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";
import type { KeyboardInputEvent } from "@/keyboard";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { ICON_SIZE } from "@/styles/theme";
import { KeyboardToggleClose } from "@/hooks/use-keyboard-toggle";
import { AGENT_SHEET_HOME, resolveAgentSheetEscape, type AgentSheetPage } from "./model-sheet-flow";
import {
  AgentSheetHome,
  AgentSheetSelectPage,
  selectPageIsSearchable,
  selectPageTitle,
  type AgentSheetControls,
} from "./sheet-home";

const SNAP_POINTS = ["80%", "90%"];
const ESCAPE_KEYS = ["Escape"] as const;
const MODEL_PAGE_KEYS = ["Escape", ...MOBILE_MODEL_PAGE_KEYBOARD_KEYS] as const;

export interface AgentSettingsDrawerProps {
  visible: boolean;
  onClose: () => void;
  /** The keyboard action that opened the drawer; it closes it too. */
  toggleActionId?: string;
  contextBridge: ContextBridge | null;
  providers: readonly ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  selectedModelLabel: string;
  canSwitchProvider: boolean;
  serverId: string | null;
  disabled: boolean;
  controls: AgentSheetControls;
  /** Drawn below the controls on Home. */
  pluginItems: ReactNode;
  profiles: AgentProfilePicker | null;
  onSelect: (provider: string, modelId: string) => void;
  onApplyProfile?: (profileId: string) => void;
  onClearProfile?: () => void;
  onEditProfiles?: () => void;
  onCreateProfile?: (seed: AgentProfileSeed) => Promise<AgentProfile | null> | void;
  onEditProfile?: (profileId: string) => void;
  onRetryProvider?: (provider: AgentProvider) => void;
  isRetryingProvider: boolean;
}

/**
 * Folded agent settings: one drawer whose page changes in place, rendered as a bottom sheet on
 * compact viewports and a centered card on wide ones. Home lays out every control; Model (which
 * also holds Profiles) and a long select each take the drawer over with a way back to Home.
 */
export function AgentSettingsDrawer({
  visible,
  onClose,
  toggleActionId,
  contextBridge,
  providers,
  selectedProvider,
  selectedModel,
  selectedModelLabel,
  canSwitchProvider,
  serverId,
  disabled,
  controls,
  pluginItems,
  profiles,
  onSelect,
  onApplyProfile,
  onClearProfile,
  onEditProfiles,
  onCreateProfile,
  onEditProfile,
  onRetryProvider,
  isRetryingProvider,
}: AgentSettingsDrawerProps) {
  const { t } = useTranslation();
  const [page, setPage] = useState<AgentSheetPage>(AGENT_SHEET_HOME);
  // Profiles open on Home for a new agent, where a profile is the quickest way to configure it.
  // `null` until the user toggles the card in this opening.
  const [profilesToggled, setProfilesToggled] = useState<boolean | null>(null);
  const profilesExpanded =
    profilesToggled ?? (profiles?.target === "draft" && profiles.rows.length > 0);
  // Select pages search with this; the Model page keeps its own.
  const [pageQuery, setPageQuery] = useState("");
  const [pageSearchKey, setPageSearchKey] = useState(0);
  const modelPage = useMobileModelPage({
    providers,
    profiles: profiles?.rows ?? null,
    canCreateProfile: Boolean(onEditProfiles),
    // Profiles lives directly on Agent settings Home above Model; unified search still covers it.
    showProfilesSection: false,
    selectedProvider,
    selectedModel,
  });

  const toggleProfiles = useCallback(() => {
    setProfilesToggled(!profilesExpanded);
  }, [profilesExpanded]);

  const goTo = useCallback((next: AgentSheetPage) => {
    Keyboard.dismiss();
    setPageQuery("");
    setPageSearchKey((key) => key + 1);
    setPage(next);
  }, []);
  const goHome = useCallback(() => goTo(AGENT_SHEET_HOME), [goTo]);
  const openModel = useCallback(() => {
    modelPage.reset();
    goTo({ kind: "model" });
  }, [goTo, modelPage]);
  const openSelect = useCallback(
    (controlId: string) => goTo({ kind: "select", controlId }),
    [goTo],
  );

  const close = useCallback(() => {
    Keyboard.dismiss();
    setPage(AGENT_SHEET_HOME);
    setProfilesToggled(null);
    setPageQuery("");
    modelPage.reset();
    onClose();
  }, [modelPage, onClose]);

  const clearPageQuery = useCallback(() => {
    setPageQuery("");
    setPageSearchKey((key) => key + 1);
  }, []);

  const handlePickModel = useCallback(
    (provider: string, modelId: string) => {
      onSelect(provider, modelId);
      goHome();
    },
    [goHome, onSelect],
  );
  const handleApplyProfile = useCallback(
    (profileId: string) => {
      onApplyProfile?.(profileId);
      close();
    },
    [close, onApplyProfile],
  );
  const handleEditProfiles = useCallback(() => {
    close();
    onEditProfiles?.();
  }, [close, onEditProfiles]);
  const handleClearProfile = useCallback(() => {
    onClearProfile?.();
    close();
  }, [close, onClearProfile]);
  const handleCreateProfile = useCallback(
    (seed: AgentProfileSeed) => {
      if (seed.modelId) onSelect(seed.provider, seed.modelId);
      close();
      void onCreateProfile?.(seed);
    },
    [close, onCreateProfile, onSelect],
  );
  const handleEditProfile = useCallback(
    (profileId: string) => {
      close();
      onEditProfile?.(profileId);
    },
    [close, onEditProfile],
  );
  const pickerActions = useMemo<ModelPickerActions>(
    () => ({
      onSelect: handlePickModel,
      onApplyProfile: handleApplyProfile,
      onClearProfile: onClearProfile ? handleClearProfile : undefined,
      onEditProfiles: onEditProfiles ? handleEditProfiles : undefined,
      onCreateProfile: onCreateProfile ? handleCreateProfile : undefined,
      onEditProfile: onEditProfile ? handleEditProfile : undefined,
      onRetryProvider,
      isRetryingProvider,
    }),
    [
      handleApplyProfile,
      handleClearProfile,
      handleCreateProfile,
      handleEditProfile,
      handleEditProfiles,
      handlePickModel,
      isRetryingProvider,
      onCreateProfile,
      onEditProfile,
      onEditProfiles,
      onClearProfile,
      onRetryProvider,
    ],
  );

  const keyboard = useMemo<SheetKeyboard>(
    () => ({
      keys: page.kind === "model" ? MODEL_PAGE_KEYS : ESCAPE_KEYS,
      onKeyDown: (event: KeyboardInputEvent) => {
        if (event.key !== "Escape") {
          return page.kind === "model"
            ? handleMobileModelPageKeyDown(modelPage, event, pickerActions)
            : false;
        }
        const query = page.kind === "model" ? modelPage.query : pageQuery;
        const step = resolveAgentSheetEscape({ page, query });
        if (step === "close") return false;
        if (step === "home") goHome();
        else if (page.kind === "model") modelPage.clearQuery();
        else clearPageQuery();
        return true;
      },
    }),
    [clearPageQuery, goHome, modelPage, page, pageQuery, pickerActions],
  );

  const header = useMemo<SheetHeader>(() => {
    const back = { onPress: goHome };
    switch (page.kind) {
      case "home":
        return { title: t("agentControls.sheet.title") };
      case "model":
        return { title: t("modelSelector.model"), back };
      case "select":
        return {
          title: selectPageTitle(page.controlId, controls, t("agentControls.mode.title")),
          back,
        };
    }
  }, [controls, goHome, page, t]);

  const footer = useMemo(() => {
    switch (page.kind) {
      case "home":
        return null;
      case "model": {
        let placeholder = t("modelSelector.searchPlaceholder");
        if (profiles && profiles.rows.length > 0) {
          placeholder = t("modelSelector.searchModelsAndProfilesPlaceholder");
        } else if (canSwitchProvider) {
          placeholder = t("modelSelector.searchAllPlaceholder");
        }
        return (
          <SheetSearchDock
            query={modelPage.query}
            searchKey={modelPage.searchKey}
            onChangeText={modelPage.setQuery}
            placeholder={placeholder}
            testID="model-search-all-input"
          />
        );
      }
      case "select":
        return selectPageIsSearchable(page.controlId, controls) ? (
          <SelectSearchDock
            controlId={page.controlId}
            controls={controls}
            query={pageQuery}
            searchKey={pageSearchKey}
            onChangeText={setPageQuery}
          />
        ) : null;
    }
  }, [
    canSwitchProvider,
    controls,
    modelPage.query,
    modelPage.searchKey,
    modelPage.setQuery,
    page,
    pageQuery,
    pageSearchKey,
    profiles,
    t,
  ]);

  const topCard = useMemo(
    () => (
      <View style={styles.topStack}>
        {profiles !== null ? (
          <CollapsibleProfilesCard
            profiles={profiles.rows}
            expanded={profilesExpanded}
            onToggle={toggleProfiles}
            serverId={serverId}
            onApplyProfile={handleApplyProfile}
            onClearProfile={handleClearProfile}
            selectedProfileId={profiles.selectedProfileId}
            onEditProfiles={onEditProfiles ? handleEditProfiles : undefined}
          />
        ) : null}
        <AgentSheetTopCard
          selectedProvider={selectedProvider}
          serverId={serverId}
          selectedModelLabel={selectedModelLabel}
          disabled={disabled}
          onOpenModel={openModel}
        />
      </View>
    ),
    [
      disabled,
      handleApplyProfile,
      handleClearProfile,
      handleEditProfiles,
      onEditProfiles,
      openModel,
      profiles,
      profilesExpanded,
      selectedModelLabel,
      selectedProvider,
      serverId,
      toggleProfiles,
    ],
  );

  let body: ReactNode;
  switch (page.kind) {
    case "home":
      body = (
        <AgentSheetHome
          controls={controls}
          disabled={disabled}
          topCard={topCard}
          footer={pluginItems}
          onOpenSelect={openSelect}
        />
      );
      break;
    case "model":
      body = (
        <MobileModelPageView
          page={modelPage}
          selectedProvider={selectedProvider}
          selectedModel={selectedModel}
          serverId={serverId}
          profiles={profiles?.rows ?? null}
          actions={pickerActions}
        />
      );
      break;
    case "select":
      body = (
        <AgentSheetSelectPage
          controlId={page.controlId}
          controls={controls}
          query={pageQuery}
          disabled={disabled}
          onPicked={goHome}
        />
      );
      break;
  }

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={close}
      snapPoints={SNAP_POINTS}
      desktopHeight="80%"
      scrollable={false}
      footer={footer}
      footerContainerStyle={getSheetSearchFooterStyle()}
      keyboard={keyboard}
      contentStyle={styles.sheetBody}
      contextBridge={contextBridge}
      testID="agent-controls-model-sheet"
    >
      <KeyboardToggleClose actionId={toggleActionId} onClose={close} />
      {/* Keyed by page, so each page opens at its top. */}
      <View key={pageKey(page)} style={styles.page}>
        {body}
      </View>
    </AdaptiveModalSheet>
  );
}

/** The Model row that heads Home. */
function AgentSheetTopCard({
  selectedProvider,
  serverId,
  selectedModelLabel,
  disabled,
  onOpenModel,
}: {
  selectedProvider: string;
  serverId: string | null;
  selectedModelLabel: string;
  disabled: boolean;
  onOpenModel: () => void;
}) {
  const { t } = useTranslation();
  const hasProvider = selectedProvider.trim().length > 0;
  const summaryLeading = useMemo(
    () =>
      hasProvider ? (
        <ModelProviderGlyph provider={selectedProvider} serverId={serverId} size={ICON_SIZE.sm} />
      ) : undefined,
    [hasProvider, selectedProvider, serverId],
  );
  return (
    <SettingsCard>
      <SettingsDetailRow
        label={t("modelSelector.model")}
        summary={selectedModelLabel}
        summaryLeading={summaryLeading}
        onPress={onOpenModel}
        disabled={disabled}
        accessibilityLabel={t("modelSelector.selectedModel", { model: selectedModelLabel })}
        testID="agent-controls-model"
      />
    </SettingsCard>
  );
}

function pageKey(page: AgentSheetPage): string {
  return page.kind === "select" ? `select:${page.controlId}` : page.kind;
}

function SelectSearchDock({
  controlId,
  controls,
  query,
  searchKey,
  onChangeText,
}: {
  controlId: string;
  controls: AgentSheetControls;
  query: string;
  searchKey: number;
  onChangeText: (query: string) => void;
}) {
  const { t } = useTranslation();
  const item = [...controls.thinkingItems, ...controls.featureItems].find(
    (candidate) => candidate.id === controlId,
  );
  const onSearchQueryChange = item?.type === "select" ? item.onSearchQueryChange : undefined;
  const handleChange = useCallback(
    (next: string) => {
      onChangeText(next);
      onSearchQueryChange?.(next);
    },
    [onChangeText, onSearchQueryChange],
  );
  return (
    <SheetSearchDock
      query={query}
      searchKey={searchKey}
      onChangeText={handleChange}
      placeholder={item ? t("common.actions.search") : t("agentControls.mode.searchPlaceholder")}
      testID="agent-controls-select-search"
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  sheetBody: {
    paddingHorizontal: 0,
    paddingTop: 0,
    paddingBottom: 0,
    gap: 0,
  },
  topStack: {
    gap: theme.spacing[3],
  },
  page: {
    flex: 1,
    minHeight: 0,
  },
}));
