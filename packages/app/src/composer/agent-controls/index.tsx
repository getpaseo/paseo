import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { router } from "expo-router";
import {
  View,
  Pressable,
  Keyboard,
  useWindowDimensions,
  type LayoutChangeEvent,
} from "react-native";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { useShallow } from "zustand/shallow";
import Settings2 from "lucide-react-native/icons/settings-2";
import { readSelectOption, type ComposerOptionControls } from "@/agent-controls/option-controls";
import { formatThinkingOptionLabel } from "@/agent-controls/labels";
import { CombinedModelSelector } from "@/components/combined-model-selector";
import {
  buildProviderSelectorProviders,
  buildSelectableProviderSelectorProviders,
  buildSelectorProvider,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import { filterSelectableModels } from "@/provider-selection/model-catalog";
import { useSessionStore } from "@/stores/session-store";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useDraftProviderOptions } from "@/hooks/use-draft-provider-options";
import {
  clearStagedProviderSwitch,
  isStagedProviderSwitchInFlight,
  type StagedProviderSwitch,
  useStagedProviderSwitch,
  useStagedProviderSwitchStore,
} from "@/composer/provider-switch";
import {
  setLiveAgentModel,
  setLiveAgentOptions,
  setLiveAgentThinkingOption,
} from "@/composer/agent-mutations";
import { resolveProviderDefinition } from "@/utils/provider-definitions";
import { mergeProviderPreferences, useFormPreferences } from "@/hooks/use-form-preferences";
import {
  AgentModeControl,
  useAgentModeCycleShortcut,
  useLiveAgentModeControl,
  type AgentModeControlValue,
} from "@/composer/agent-controls/mode-control";
import { AgentProfileControl } from "@/composer/agent-controls/profile-control";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import type {
  AgentOptionControl,
  JsonValue,
  ProviderOptions,
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
} from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import {
  getAgentControlHintKey,
  resolveAgentModelSelection,
  resolveProviderSnapshotEntry,
} from "@/composer/agent-controls/utils";
import { COMPACT_CONTENT_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import {
  controlSizingForLayout,
  TOOLBAR_CONTROL_GAP,
  toolbarGlyphColor,
  type ToolbarGlyphs,
  toolbarSlot,
} from "@/components/ui/control-geometry";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { useToast } from "@/contexts/toast-context";
import { toErrorMessage } from "@/utils/error-messages";
import { showProviderNoticeToast } from "@/utils/provider-notice-toast";
import {
  useAgentControlCommandCenterActions,
  type AgentControlCommandCenterSource,
} from "@/command-center/agent-control-registration";
import { useShortcutKeys } from "@/keyboard";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import {
  composerToolbarGeometry,
  resolveComposerControlDensity,
  resolveComposerControlPresentation,
  type ComposerControlDensity,
  type ComposerControlPresence,
  type ComposerControlPresentation,
  type ComposerToolbarGeometry,
} from "@/composer/agent-controls/layout";
import { ComposerControlLayoutProvider } from "@/composer/agent-controls/layout-context";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";
import {
  ComposerControls,
  ControlTooltipHint,
  type ComposerControlItem,
} from "@/composer/agent-controls/composer-control";
import {
  useAgentControlItems,
  useEffortCycleShortcut,
  useModelPickerShortcut,
} from "@/composer/agent-controls/control-items";
import { CompactModelSheet } from "@/composer/agent-controls/model-sheet";
import type { AgentSheetControls } from "@/composer/agent-controls/sheet-home";
import { useComposerSheetBridge } from "@/composer/agent-controls/sheet-bridge";
import { draftComposerAgent } from "@/composer/draft/composer-agent";
import { agentComposer } from "@/composer/agent-composer";
import { composerModelFromHalves } from "@/composer/halves-model";
import { ComposerModelProvider } from "@/composer/model";
import { ComposerAgentProvider, useComposerInput } from "@/composer/session";
import { PluginComposerItems, usePluginComposerItemCount } from "@/plugins/composer-items";
import {
  PluginToolbarSlot,
  usePluginToolbarWidth,
} from "@/composer/agent-controls/plugin-toolbar-slot";
import {
  useActiveAgentProfile,
  useAgentProfileEditor,
  useAgentProfilePicker,
  type AgentProfile,
  type AgentProfileApplyTarget,
  type AgentProfileEditorControls,
  type AgentProfilePicker,
  type AgentProfileRef,
  type AgentProfileSeed,
  type DraftAgentProfileControls,
  type MaterializedAgentProfile,
  type ResolvedAgentProfile,
} from "@/agent-profiles";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";

interface AgentControlOption {
  id: string;
  label: string;
}

const EMPTY_AGENT_PROVIDER_DEFINITIONS: AgentProviderDefinition[] = [];
const EMPTY_OPTIONS: ProviderOptions = {};

interface ControlledAgentControlsProps {
  provider: string;
  modelOptions?: AgentControlOption[];
  selectedModelId?: string;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  thinkingOptions?: AgentControlOption[];
  selectedThinkingOptionId?: string;
  onSelectThinkingOption?: (thinkingOptionId: string) => void;
  disabled?: boolean;
  isModelLoading?: boolean;
  modelSelectorProviders?: ProviderSelectorProvider[];
  activeProfile?: ResolvedAgentProfile | null;
  agentProfiles?: AgentProfilePicker | null;
  onApplyAgentProfile?: (profileId: string) => void;
  onEditAgentProfiles?: () => void;
  onCreateAgentProfile?: (seed: AgentProfileSeed) => Promise<AgentProfile | null> | void;
  onEditAgentProfile?: (profileId: string) => void;
  optionControls?: ComposerOptionControls;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider?: boolean;
  modeControl?: AgentModeControlValue | null;
  modelSelectorServerId?: string | null;
  isCompactLayout?: boolean;
}

export interface DraftAgentControlsProps {
  providerDefinitions: AgentProviderDefinition[];
  selectedProvider: AgentProvider | null;
  modeOptions: AgentMode[];
  selectedMode: string;
  onSelectMode: (modeId: string) => void;
  models: AgentModelDefinition[];
  selectedModel: string;
  effectiveModelId: string;
  onSelectModel: (modelId: string) => void;
  isModelLoading: boolean;
  modelSelectorProviders: ProviderSelectorProvider[];
  isAllModelsLoading: boolean;
  /** `false` when the provider is unknown or not ready. */
  onSelectProviderAndModel: (provider: AgentProvider, modelId: string) => boolean;
  thinkingOptions: NonNullable<AgentModelDefinition["thinkingOptions"]>;
  selectedThinkingOptionId: string;
  onSelectThinkingOption: (thinkingOptionId: string) => void;
  selectedProfileId?: string;
  onApplyAgentProfile: DraftAgentProfileControls["applyProfile"];
  /** The controls the daemon described for the draft; absent until it answers. */
  optionControls?: ComposerOptionControls;
  /** What the draft will create with, edits included, whether or not the daemon has answered. */
  options: ProviderOptions;
  onSetOption: (key: string, value: unknown) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider?: boolean;
  disabled?: boolean;
  modelSelectorServerId?: string | null;
  isCompactLayout?: boolean;
  /** Which composer a plugin's `useComposer()` reports. */
  context?: "draft" | "new-workspace";
  /** What plugins set on the agent this draft creates. */
  metadata: Record<string, JsonValue>;
  onSetMetadata: (patch: Record<string, JsonValue>) => void;
}

interface AgentControlsProps {
  showToolbar: boolean;
  agentId: string;
  serverId: string;
  onDropdownClose?: () => void;
  isCompactLayout?: boolean;
}

function AgentControlCommandCenterRegistration({
  sourceId,
  enabled,
  controls,
}: {
  sourceId: string;
  enabled: boolean;
  controls: AgentControlCommandCenterSource;
}) {
  const { isCommandCenterTarget } = useComposerKeyboardScope();
  useAgentControlCommandCenterActions({
    sourceId,
    enabled: enabled && isCommandCenterTarget,
    controls,
  });
  return null;
}

function findOptionLabel(
  options: AgentControlOption[] | undefined,
  selectedId: string | undefined,
  fallback: string,
) {
  if (!options || options.length === 0) {
    return fallback;
  }
  const selected = options.find((option) => option.id === selectedId);
  return selected?.label ?? fallback;
}

function toCommandCenterModes(modeControl: AgentModeControlValue | null) {
  if (!modeControl) return undefined;
  return {
    options: modeControl.modeOptions,
    selectedId: modeControl.selectedModeId,
    select: modeControl.onSelectMode,
  };
}

function getModeProviderDefinitions(modeControl: AgentModeControlValue | null) {
  return modeControl?.providerDefinitions ?? EMPTY_AGENT_PROVIDER_DEFINITIONS;
}

type ActiveSheet = "features" | null;

function resolveHasAnyControl({
  canSelectModel,
  hasActiveProfile,
  thinkingOptions,
  controls,
  hasMode,
  pluginItemCount,
}: {
  canSelectModel: boolean;
  hasActiveProfile: boolean;
  thinkingOptions: AgentControlOption[] | undefined;
  controls: readonly AgentOptionControl[] | undefined;
  hasMode: boolean;
  pluginItemCount: number;
}) {
  return (
    canSelectModel ||
    hasActiveProfile ||
    Boolean(thinkingOptions?.length) ||
    Boolean(controls?.length) ||
    hasMode ||
    pluginItemCount > 0
  );
}

function toThinkingControlOptions(options: AgentControlOption[] | undefined): AgentControlOption[] {
  return (options ?? []).map((option) => ({
    id: option.id,
    label: formatThinkingOptionLabel(option),
  }));
}

/**
 * The picker's edit shortcut. Agent profiles are host config, so it lands on the
 * host settings section that owns the list.
 */
function useEditAgentProfilesNavigation(
  serverId: string | null,
  isSupported: boolean,
): (() => void) | undefined {
  const handleEdit = useCallback(() => {
    if (!serverId) return;
    router.push(buildSettingsHostSectionRoute(serverId, "agent-profiles"));
  }, [serverId]);
  return serverId && isSupported ? handleEdit : undefined;
}

function resolveAgentProfileEditorActions(
  isSupported: boolean,
  editor: AgentProfileEditorControls,
): {
  create?: (seed: AgentProfileSeed) => Promise<AgentProfile | null>;
  edit?: (profileId: string) => void;
} {
  if (!isSupported) {
    return {};
  }
  return {
    create: editor.quickCreateFromModel,
    edit: editor.openEdit,
  };
}

function buildFallbackModelSelectorProviders(
  provider: string,
  modelOptions: AgentControlOption[] | undefined,
): ProviderSelectorProvider[] {
  if (!modelOptions || modelOptions.length === 0) {
    return [];
  }
  return [
    {
      id: provider,
      label: provider,
      modelSelection: {
        kind: "models",
        rows: modelOptions.map((option) => ({
          favoriteKey: `${provider}:${option.id}`,
          provider,
          providerLabel: provider,
          modelId: option.id,
          modelLabel: option.label,
        })),
      },
    },
  ];
}

function pickSheetModel({
  nextProviderId,
  modelId,
  onSelectProviderAndModel,
  onSelectModel,
}: {
  nextProviderId: string;
  modelId: string;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  onSelectModel?: (modelId: string) => void;
}) {
  if (onSelectProviderAndModel) {
    onSelectProviderAndModel(nextProviderId, modelId);
    return;
  }
  onSelectModel?.(modelId);
}

function pickDesktopModel({
  nextProviderId,
  modelId,
  currentProvider,
  onSelectModel,
  onSelectProviderAndModel,
}: {
  nextProviderId: string;
  modelId: string;
  currentProvider: string;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
}) {
  if (onSelectProviderAndModel) {
    onSelectProviderAndModel(nextProviderId, modelId);
    return;
  }
  if (nextProviderId === currentProvider) {
    onSelectModel?.(modelId);
  }
}

type AgentControlsSlice = {
  provider: string;
  cwd: string | null;
  runtimeModelId: string | null;
  model: string | null | undefined;
  options: ProviderOptions | undefined;
  controls: AgentOptionControl[] | undefined;
  runtimeThinkingOptionId: string | null;
  thinkingOptionId: string | null | undefined;
  profile: AgentProfileRef | undefined;
} | null;

function selectAgentControlsSlice(
  state: ReturnType<typeof useSessionStore.getState>,
  serverId: string,
  agentId: string,
): AgentControlsSlice {
  const currentAgent = state.sessions[serverId]?.agents?.get(agentId) ?? null;
  if (!currentAgent) {
    return null;
  }
  return {
    provider: currentAgent.provider,
    cwd: currentAgent.cwd,
    runtimeModelId: currentAgent.runtimeInfo?.model ?? null,
    model: currentAgent.model,
    options: currentAgent.options,
    controls: currentAgent.controls,
    runtimeThinkingOptionId: currentAgent.runtimeInfo?.thinkingOptionId ?? null,
    thinkingOptionId: currentAgent.thinkingOptionId,
    profile: currentAgent.profile,
  };
}

function resolveSnapshotModeIds(
  entry: ReturnType<typeof resolveProviderSnapshotEntry>,
): string[] | null {
  if (entry?.status !== "ready" || !entry.modes) {
    return null;
  }
  return entry.modes.map((mode) => mode.id);
}

function buildAgentProviderDefinitions(
  agentProvider: string | undefined,
  snapshotEntries: ReturnType<typeof useProvidersSnapshot>["entries"],
): AgentProviderDefinition[] {
  const definition = agentProvider
    ? resolveProviderDefinition(agentProvider, snapshotEntries)
    : undefined;
  return definition ? [definition] : [];
}

function buildAgentProviderModels(
  agentProvider: string | undefined,
  models: AgentModelDefinition[] | null,
): Map<string, AgentModelDefinition[]> {
  const map = new Map<string, AgentModelDefinition[]>();
  if (agentProvider && models) {
    map.set(agentProvider, models);
  }
  return map;
}

function resolveFeatureControlPresence(optionControls: ComposerOptionControls | undefined) {
  return (optionControls?.controls ?? []).map((control) => {
    if (control.type === "toggle") return { type: "toggle" as const };
    if (control.desktopTrigger === "icon") return { type: "select" as const, label: null };
    const selected = readSelectOption(control, optionControls?.options ?? {});
    const choice = control.choices.find((candidate) => candidate.value === selected);
    return {
      type: "select" as const,
      label: choice?.label ?? control.label,
    };
  });
}

function resolveActiveProfileId(profile: ResolvedAgentProfile | null | undefined): string | null {
  return profile ? profile.id : null;
}

function resolveActiveProfileName(profile: ResolvedAgentProfile | null | undefined): string | null {
  return profile ? profile.name : null;
}

function resolveActiveProfileOrNull(
  profile: ResolvedAgentProfile | null | undefined,
): ResolvedAgentProfile | null {
  return profile ?? null;
}

function densityFolds(density: ComposerControlDensity): boolean {
  return resolveComposerControlPresentation(density).foldControls;
}

/** Attach button + trailing actions + composer horizontal margins on compact toolbars. */
const COMPACT_TOOLBAR_CHROME_RESERVED_WIDTH = 195;

function resolveCompactFallbackDensity(input: {
  viewportWidth: number;
  controls: ComposerControlPresence;
  geometry: ComposerToolbarGeometry;
}): ComposerControlDensity {
  if (input.viewportWidth <= 0) return "compact";
  return resolveComposerControlDensity({
    availableWidth: Math.max(0, input.viewportWidth - COMPACT_TOOLBAR_CHROME_RESERVED_WIDTH),
    currentDensity: "compact",
    controls: input.controls,
    geometry: input.geometry,
    minimumDensity: "compact",
  });
}

function resolveEffectiveControlDensity(input: {
  density: ComposerControlDensity;
  isCompact: boolean;
  compactFallbackDensity: ComposerControlDensity;
}): ComposerControlDensity {
  if (input.isCompact && !densityFolds(input.density)) {
    return input.compactFallbackDensity;
  }
  return input.density;
}

function resolveControlsCompactMode(input: {
  viewportWidth: number;
  isCompactLayout: boolean | undefined;
  isCompactFormFactor: boolean;
}): boolean {
  // A viewport narrower than COMPACT_CONTENT_WIDTH (500pt) guarantees the composer is compact
  // synchronously on Frame 1 before `useContainerWidthBelow`'s `onLayout` fires, while 500..599pt
  // windows keep their container-measured non-folded density.
  if (input.viewportWidth < COMPACT_CONTENT_WIDTH) {
    return true;
  }
  return input.isCompactLayout ?? input.isCompactFormFactor;
}

function ControlledAgentControls({
  provider,
  modelOptions,
  selectedModelId,
  onSelectModel,
  onSelectProviderAndModel,
  thinkingOptions,
  selectedThinkingOptionId,
  onSelectThinkingOption,
  disabled = false,
  isModelLoading = false,
  modelSelectorProviders,
  activeProfile,
  agentProfiles = null,
  onApplyAgentProfile,
  onEditAgentProfiles,
  onCreateAgentProfile,
  onEditAgentProfile,
  optionControls,
  onDropdownClose,
  onModelSelectorOpen,
  onRetryModelProvider,
  isRetryingModelProvider = false,
  modeControl,
  modelSelectorServerId = null,
  isCompactLayout,
}: ControlledAgentControlsProps) {
  const { t } = useTranslation();
  const isCompactFormFactor = useIsCompactFormFactor();
  const { width: viewportWidth } = useViewportSnapshot();
  const isCompact = resolveControlsCompactMode({
    viewportWidth,
    isCompactLayout,
    isCompactFormFactor,
  });
  // Control sizes follow the window layout, as the toolbar's stylesheet does. A narrow pane in a
  // wide window (`isCompactLayout`) changes which labels show, never how large a control is.
  const toolbarSizing = controlSizingForLayout(isCompactFormFactor);
  const toolbarGeometry = useMemo(() => composerToolbarGeometry(toolbarSizing), [toolbarSizing]);
  const { fontScale } = useWindowDimensions();
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>(null);
  const [openSelector, setOpenSelector] = useState<string | null>(null);
  useAgentModeCycleShortcut(modeControl);
  // A compact composer always folds its controls into the model sheet; the width budget decides
  // whether the profile and model keep their labels.
  const minimumDensity: ComposerControlDensity = isCompact ? "compact" : "full";

  const canSelectModel = Boolean(onSelectModel);
  const canSelectThinking = Boolean(
    onSelectThinkingOption && thinkingOptions && thinkingOptions.length > 0,
  );
  const pluginItemCount = usePluginComposerItemCount(modelSelectorServerId);
  const { width: pluginItemsWidth, onLayout: handlePluginItemsLayout } = usePluginToolbarWidth();

  const formattedThinkingOptions = useMemo(
    () => toThinkingControlOptions(thinkingOptions),
    [thinkingOptions],
  );
  const displayThinking = findOptionLabel(
    formattedThinkingOptions,
    selectedThinkingOptionId,
    formattedThinkingOptions[0]?.label ?? t("agentControls.thinking.unknown"),
  );

  const resolvedActiveProfile = resolveActiveProfileOrNull(activeProfile);
  const hasAnyControl = resolveHasAnyControl({
    canSelectModel,
    hasActiveProfile: resolvedActiveProfile !== null,
    thinkingOptions,
    controls: optionControls?.controls,
    hasMode: modeControl !== null && modeControl !== undefined,
    pluginItemCount,
  });
  const featureControls = useMemo(
    () => resolveFeatureControlPresence(optionControls),
    [optionControls],
  );
  const profileLabel = resolveActiveProfileName(resolvedActiveProfile);
  const controlPresence = useMemo(
    () => ({
      hasModel: canSelectModel,
      hasThinking: canSelectThinking,
      hasMode: modeControl !== null && modeControl !== undefined,
      features: featureControls,
      profileLabel,
      pluginItemsWidth,
      fontScale,
    }),
    [
      canSelectModel,
      canSelectThinking,
      featureControls,
      fontScale,
      modeControl,
      pluginItemsWidth,
      profileLabel,
    ],
  );
  const compactFallbackDensity = useMemo(
    () =>
      resolveCompactFallbackDensity({
        viewportWidth,
        controls: controlPresence,
        geometry: toolbarGeometry,
      }),
    [controlPresence, toolbarGeometry, viewportWidth],
  );
  const initialDensity: ComposerControlDensity = isCompact
    ? compactFallbackDensity
    : minimumDensity;
  const [density, setDensity] = useState<ComposerControlDensity>(initialDensity);
  const densityRef = useRef<ComposerControlDensity>(initialDensity);
  const availableWidthRef = useRef(0);
  // When a mounted composer enters compact mode across a viewport resize, fold synchronously on
  // the same render so the desktop model selector never flashes or intercepts a click/shortcut
  // before `updateDensityForWidth` commits.
  const effectiveDensity = resolveEffectiveControlDensity({
    density,
    isCompact,
    compactFallbackDensity,
  });
  const presentation = useMemo(
    () => resolveComposerControlPresentation(effectiveDensity),
    [effectiveDensity],
  );
  const layoutContextValue = useMemo(
    () => ({
      glyphs: toolbarGeometry.glyphs,
      presentation,
    }),
    [presentation, toolbarGeometry],
  );

  const updateDensityForWidth = useCallback(
    (availableWidth: number) => {
      const nextDensity = resolveComposerControlDensity({
        availableWidth,
        currentDensity: densityRef.current,
        controls: controlPresence,
        geometry: toolbarGeometry,
        minimumDensity,
      });
      if (nextDensity === densityRef.current) return;
      // Folding swaps the toolbar controls for the model sheet and back, so whatever menu or
      // sheet was open belonged to controls that are gone.
      if (densityFolds(nextDensity) !== densityFolds(densityRef.current)) {
        setOpenSelector(null);
        setActiveSheet(null);
      }
      densityRef.current = nextDensity;
      setDensity(nextDensity);
    },
    [controlPresence, minimumDensity, toolbarGeometry],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const availableWidth = readMeasuredWidth(event);
      if (availableWidth === null) return;
      availableWidthRef.current = availableWidth;
      updateDensityForWidth(availableWidth);
    },
    [updateDensityForWidth],
  );

  useLayoutEffect(() => {
    if (availableWidthRef.current > 0) {
      updateDensityForWidth(availableWidthRef.current);
    }
  }, [updateDensityForWidth]);

  const fallbackModelSelectorProviders = useMemo(
    () => buildFallbackModelSelectorProviders(provider, modelOptions),
    [modelOptions, provider],
  );
  const effectiveModelSelectorProviders = modelSelectorProviders ?? fallbackModelSelectorProviders;

  const thinking = useMemo(
    () =>
      canSelectThinking && onSelectThinkingOption
        ? {
            options: formattedThinkingOptions,
            selectedId: selectedThinkingOptionId,
            onSelect: onSelectThinkingOption,
            displayLabel: displayThinking,
          }
        : null,
    [
      canSelectThinking,
      displayThinking,
      formattedThinkingOptions,
      onSelectThinkingOption,
      selectedThinkingOptionId,
    ],
  );
  const effortKeys = useEffortCycleShortcut(thinking, disabled);
  const items = useAgentControlItems({
    surface: presentation.foldControls ? "sheet" : "toolbar",
    presentation,
    thinking,
    optionControls,
  });

  const handleToolbarOpenChange = useCallback(
    (id: string | null) => {
      setOpenSelector(id);
      if (id === null) onDropdownClose?.();
    },
    [onDropdownClose],
  );

  const handleDesktopModelSelect = useCallback(
    (nextProviderId: string, modelId: string) => {
      pickDesktopModel({
        nextProviderId,
        modelId,
        currentProvider: provider,
        onSelectModel,
        onSelectProviderAndModel,
      });
    },
    [onSelectModel, onSelectProviderAndModel, provider],
  );

  const handleOpenSheet = useCallback((sheet: Exclude<ActiveSheet, null>) => {
    Keyboard.dismiss();
    setActiveSheet(sheet);
  }, []);

  const handleCloseSheet = useCallback(() => {
    setActiveSheet(null);
    if (!presentation.foldControls) onDropdownClose?.();
  }, [onDropdownClose, presentation.foldControls]);

  const handleSheetModelSelect = useCallback(
    (nextProviderId: string, modelId: string) => {
      pickSheetModel({
        nextProviderId,
        modelId,
        onSelectProviderAndModel,
        onSelectModel,
      });
    },
    [onSelectModel, onSelectProviderAndModel],
  );

  if (!hasAnyControl) {
    return null;
  }

  return (
    <ComposerControlLayoutProvider value={layoutContextValue}>
      <View style={styles.container} onLayout={handleLayout} testID="agent-controls-toolbar">
        {!presentation.foldControls ? (
          <DesktopAgentControlsContent
            provider={provider}
            selectedModelId={selectedModelId}
            thinkingItems={items.thinking}
            effortKeys={effortKeys}
            featureItems={items.features}
            onApplyAgentProfile={onApplyAgentProfile}
            onEditAgentProfiles={onEditAgentProfiles}
            onCreateAgentProfile={onCreateAgentProfile}
            onEditAgentProfile={onEditAgentProfile}
            onDropdownClose={onDropdownClose}
            onModelSelectorOpen={onModelSelectorOpen}
            onRetryModelProvider={onRetryModelProvider}
            isRetryingModelProvider={isRetryingModelProvider}
            activeProfile={resolvedActiveProfile}
            agentProfiles={agentProfiles}
            disabled={disabled}
            isModelLoading={isModelLoading}
            canSelectModel={canSelectModel}
            modelSelectorProviders={effectiveModelSelectorProviders}
            openSelector={openSelector}
            handleDesktopModelSelect={handleDesktopModelSelect}
            handleToolbarOpenChange={handleToolbarOpenChange}
            handleSheetOpenChange={setOpenSelector}
            modeControl={modeControl}
            presentation={presentation}
            hasPluginItems={pluginItemsWidth > 0}
            glyphs={layoutContextValue.glyphs}
            activeSheet={activeSheet}
            handleOpenSheet={handleOpenSheet}
            handleCloseSheet={handleCloseSheet}
            modelSelectorServerId={modelSelectorServerId}
          />
        ) : (
          <SheetAgentControlsContent
            provider={provider}
            selectedModelId={selectedModelId}
            thinkingItems={items.thinking}
            effortKeys={effortKeys}
            featureItems={items.features}
            onApplyAgentProfile={onApplyAgentProfile}
            onEditAgentProfiles={onEditAgentProfiles}
            onCreateAgentProfile={onCreateAgentProfile}
            onEditAgentProfile={onEditAgentProfile}
            onDropdownClose={onDropdownClose}
            onModelSelectorOpen={onModelSelectorOpen}
            onRetryModelProvider={onRetryModelProvider}
            isRetryingModelProvider={isRetryingModelProvider}
            activeProfile={resolvedActiveProfile}
            agentProfiles={agentProfiles}
            disabled={disabled}
            isModelLoading={isModelLoading}
            canSelectModel={canSelectModel}
            modelSelectorProviders={effectiveModelSelectorProviders}
            openSelector={openSelector}
            displayThinking={thinking ? displayThinking : null}
            handleSheetModelSelect={handleSheetModelSelect}
            handleSheetOpenChange={setOpenSelector}
            modeControl={modeControl}
            glyphs={layoutContextValue.glyphs}
            showLabels={presentation.showModelLabel}
            modelSelectorServerId={modelSelectorServerId}
            canSwitchProvider={Boolean(onSelectProviderAndModel)}
          />
        )}
        {!isCompact ? (
          <PluginToolbarSlot
            serverId={modelSelectorServerId}
            width={pluginItemsWidth}
            fits={!presentation.aggregateFeatures}
            onLayout={handlePluginItemsLayout}
          />
        ) : null}
      </View>
    </ComposerControlLayoutProvider>
  );
}

interface AgentControlsContentProps {
  provider: string;
  selectedModelId?: string;
  thinkingItems: ComposerControlItem[];
  effortKeys: ReturnType<typeof useShortcutKeys>;
  featureItems: ComposerControlItem[];
  onApplyAgentProfile?: (profileId: string) => void;
  onEditAgentProfiles?: () => void;
  onCreateAgentProfile?: (seed: AgentProfileSeed) => Promise<AgentProfile | null> | void;
  onEditAgentProfile?: (profileId: string) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider: boolean;
  activeProfile: ResolvedAgentProfile | null;
  agentProfiles: AgentProfilePicker | null;
  disabled: boolean;
  isModelLoading: boolean;
  canSelectModel: boolean;
  modelSelectorProviders: ProviderSelectorProvider[];
  openSelector: string | null;
  handleSheetOpenChange: (id: string | null) => void;
  modeControl?: AgentModeControlValue | null;
  glyphs: ToolbarGlyphs;
  modelSelectorServerId: string | null;
}

interface DesktopAgentControlsContentProps extends AgentControlsContentProps {
  handleDesktopModelSelect: (providerId: string, modelId: string) => void;
  handleToolbarOpenChange: (id: string | null) => void;
  presentation: ComposerControlPresentation;
  hasPluginItems: boolean;
  activeSheet: ActiveSheet;
  handleOpenSheet: (sheet: Exclude<ActiveSheet, null>) => void;
  handleCloseSheet: () => void;
}

function DesktopAgentControlsContent(props: DesktopAgentControlsContentProps) {
  const sheetBridge = useComposerSheetBridge();
  const { theme } = useUnistyles();
  const { t } = useTranslation();
  const {
    provider,
    selectedModelId,
    thinkingItems,
    effortKeys,
    featureItems,
    onApplyAgentProfile,
    onEditAgentProfiles,
    onCreateAgentProfile,
    onEditAgentProfile,
    onDropdownClose,
    onModelSelectorOpen,
    onRetryModelProvider,
    isRetryingModelProvider,
    activeProfile,
    agentProfiles,
    disabled,
    isModelLoading,
    canSelectModel,
    modelSelectorProviders,
    openSelector,
    handleDesktopModelSelect,
    handleToolbarOpenChange,
    handleSheetOpenChange,
    modeControl,
    presentation,
    hasPluginItems,
    glyphs,
    activeSheet,
    handleOpenSheet,
    handleCloseSheet,
    modelSelectorServerId,
  } = props;
  const { action: toggleAction, keys: modelKeys } = useModelPickerShortcut(disabled);
  const modelToolbar = useMemo(
    () => ({
      glyph: glyphs.label,
      showCaret: presentation.showCarets,
      tooltip: (
        <ControlTooltipHint label={t(getAgentControlHintKey("model"))} shortcutKeys={modelKeys} />
      ),
    }),
    [glyphs.label, presentation.showCarets, t, modelKeys],
  );
  const featuresSheetHeader = useMemo<SheetHeader>(
    () => ({ title: t("agentControls.features.title") }),
    [t],
  );
  const handleOpenFeatures = useCallback(() => handleOpenSheet("features"), [handleOpenSheet]);
  const hasFeatures = featureItems.length > 0 || hasPluginItems;
  return (
    <>
      <AgentProfileControl
        activeProfile={activeProfile}
        agentProfiles={agentProfiles}
        provider={provider}
        serverId={modelSelectorServerId}
        disabled={disabled}
        onApplyProfile={onApplyAgentProfile}
        onEditProfiles={onEditAgentProfiles}
        onOpen={onModelSelectorOpen}
        onClose={onDropdownClose}
      />

      {canSelectModel ? (
        <View style={styles.modelControl}>
          <CombinedModelSelector
            providers={modelSelectorProviders}
            selectedProvider={provider}
            selectedModel={selectedModelId ?? ""}
            onSelect={handleDesktopModelSelect}
            profiles={agentProfiles}
            onApplyProfile={onApplyAgentProfile}
            onEditProfiles={onEditAgentProfiles}
            onCreateProfile={onCreateAgentProfile}
            onEditProfile={onEditAgentProfile}
            isLoading={isModelLoading}
            disabled={disabled}
            toggleAction={toggleAction}
            onOpen={onModelSelectorOpen}
            onClose={onDropdownClose}
            onRetryProvider={onRetryModelProvider}
            isRetryingProvider={isRetryingModelProvider}
            serverId={modelSelectorServerId}
            desktopPlacement="top-start"
            toolbar={modelToolbar}
          />
        </View>
      ) : null}

      <ComposerControls
        items={thinkingItems}
        shortcutKeys={effortKeys}
        surface="toolbar"
        disabled={disabled}
        openId={openSelector}
        onOpenIdChange={handleToolbarOpenChange}
      />

      {modeControl ? <AgentModeControl {...modeControl} onClose={onDropdownClose} /> : null}

      {presentation.aggregateFeatures && hasFeatures ? (
        <>
          <Pressable
            onPress={handleOpenFeatures}
            disabled={disabled}
            style={styles.modeIconBadge}
            accessibilityRole="button"
            accessibilityLabel={t("agentControls.features.open")}
            testID="agent-controls-features"
          >
            <ComposerToolbarGlyph role="icon">
              <Settings2
                size={glyphs.icon.size}
                strokeWidth={glyphs.icon.strokeWidth}
                color={toolbarGlyphColor(theme, glyphs.icon.tone)}
              />
            </ComposerToolbarGlyph>
          </Pressable>
          <AdaptiveModalSheet
            header={featuresSheetHeader}
            visible={activeSheet === "features"}
            onClose={handleCloseSheet}
            contextBridge={sheetBridge}
            testID="agent-features-sheet"
          >
            <ComposerControls
              items={featureItems}
              surface="sheet"
              disabled={disabled}
              openId={openSelector}
              onOpenIdChange={handleSheetOpenChange}
            />
            <PluginComposerItems serverId={modelSelectorServerId} surface="sheet" />
          </AdaptiveModalSheet>
        </>
      ) : (
        <ComposerControls
          items={featureItems}
          surface="toolbar"
          disabled={disabled}
          openId={openSelector}
          onOpenIdChange={handleToolbarOpenChange}
          onActionComplete={onDropdownClose}
        />
      )}
    </>
  );
}

interface SheetAgentControlsContentProps extends AgentControlsContentProps {
  showLabels: boolean;
  displayThinking: string | null;
  handleSheetModelSelect: (providerId: string, modelId: string) => void;
  canSwitchProvider: boolean;
}

function SheetAgentControlsContent(props: SheetAgentControlsContentProps) {
  const sheetBridge = useComposerSheetBridge();
  const {
    provider,
    selectedModelId,
    thinkingItems,
    effortKeys,
    featureItems,
    onApplyAgentProfile,
    onEditAgentProfiles,
    onCreateAgentProfile,
    onEditAgentProfile,
    onDropdownClose,
    onModelSelectorOpen,
    onRetryModelProvider,
    isRetryingModelProvider,
    activeProfile,
    agentProfiles,
    disabled,
    isModelLoading,
    canSelectModel,
    modelSelectorProviders,
    openSelector,
    displayThinking,
    handleSheetModelSelect,
    handleSheetOpenChange,
    modeControl,
    glyphs,
    showLabels,
    modelSelectorServerId,
    canSwitchProvider,
  } = props;

  const sheetControls = useMemo<AgentSheetControls>(
    () => ({ thinkingItems, featureItems, modeControl: modeControl ?? null }),
    [featureItems, modeControl, thinkingItems],
  );
  const pluginItems = useMemo(
    () => <PluginComposerItems serverId={modelSelectorServerId} surface="sheet" />,
    [modelSelectorServerId],
  );

  return (
    <>
      <AgentProfileControl
        activeProfile={activeProfile}
        agentProfiles={agentProfiles}
        provider={provider}
        serverId={modelSelectorServerId}
        disabled={disabled}
        onApplyProfile={onApplyAgentProfile}
        onEditProfiles={onEditAgentProfiles}
        onOpen={onModelSelectorOpen}
        onClose={onDropdownClose}
      />

      {canSelectModel ? (
        <CompactModelSheet
          providers={modelSelectorProviders}
          selectedProvider={provider}
          selectedModel={selectedModelId ?? ""}
          thinkingLabel={displayThinking}
          effortKeys={effortKeys}
          onSelect={handleSheetModelSelect}
          activeProfile={activeProfile}
          profiles={agentProfiles}
          onApplyProfile={onApplyAgentProfile}
          onEditProfiles={onEditAgentProfiles}
          onCreateProfile={onCreateAgentProfile}
          onEditProfile={onEditAgentProfile}
          contextBridge={sheetBridge}
          isLoading={isModelLoading}
          disabled={disabled}
          onOpen={onModelSelectorOpen}
          onClose={onDropdownClose}
          onRetryProvider={onRetryModelProvider}
          isRetryingProvider={isRetryingModelProvider}
          serverId={modelSelectorServerId}
          glyphs={glyphs}
          showLabels={showLabels}
          canSwitchProvider={canSwitchProvider}
          controls={sheetControls}
          pluginItems={pluginItems}
          openControlId={openSelector}
          onOpenControlIdChange={handleSheetOpenChange}
        />
      ) : null}
    </>
  );
}

function useAgentOptionControls(
  agent: { controls?: AgentOptionControl[]; options?: ProviderOptions } | null | undefined,
  onSetOption: ComposerOptionControls["onSetOption"],
): ComposerOptionControls {
  const controls = agent?.controls;
  const options = agent?.options;
  return useMemo(
    () => ({ controls: controls ?? [], options: options ?? EMPTY_OPTIONS, onSetOption }),
    [controls, onSetOption, options],
  );
}

function resolveActiveStagedSwitch(
  supportsProviderSwitching: boolean,
  rawStagedSwitch: StagedProviderSwitch | null,
  liveProvider: string | undefined,
): StagedProviderSwitch | null {
  if (!supportsProviderSwitching || !rawStagedSwitch || !liveProvider) {
    return null;
  }
  return rawStagedSwitch.provider !== liveProvider ? rawStagedSwitch : null;
}

function resolveDraftTargetModelId(
  modelId: string,
  preferredModel: string | undefined,
  nextModels: AgentModelDefinition[] | null,
): string | null {
  if (modelId) return modelId;
  if (preferredModel) return preferredModel;
  const defaultModel = nextModels?.find((m) => m.isDefault);
  return defaultModel?.id ?? nextModels?.[0]?.id ?? null;
}

function resolveDraftThinkingOptionId(
  targetModelId: string | null,
  targetModel: AgentModelDefinition | undefined,
  thinkingByModel: Record<string, string> | undefined,
): string | null {
  const preferred = targetModelId ? thinkingByModel?.[targetModelId] : undefined;
  if (preferred) return preferred;
  return targetModel?.defaultThinkingOptionId ?? targetModel?.thinkingOptions?.[0]?.id ?? null;
}

function resolveDraftModeId(
  preferredMode: string | undefined,
  nextEntry: ReturnType<typeof resolveProviderSnapshotEntry>,
): string | null {
  if (preferredMode) return preferredMode;
  return nextEntry?.defaultModeId ?? nextEntry?.modes?.[0]?.id ?? null;
}

function buildStagedProviderSwitchDraft(input: {
  nextProvider: string;
  modelId: string;
  snapshotEntries: ReturnType<typeof useProvidersSnapshot>["entries"];
  providerPreferences: ReturnType<typeof useFormPreferences>["preferences"]["providerPreferences"];
}): StagedProviderSwitch {
  const { nextProvider, modelId, snapshotEntries, providerPreferences } = input;
  const nextEntry = resolveProviderSnapshotEntry(snapshotEntries, nextProvider);
  const nextModels = filterSelectableModels(nextEntry?.models ?? null);
  const preferred = providerPreferences?.[nextProvider];
  const targetModelId = resolveDraftTargetModelId(modelId, preferred?.model, nextModels);
  const targetModel = nextModels?.find((m) => m.id === targetModelId);
  return {
    provider: nextProvider,
    model: targetModelId,
    thinkingOptionId: resolveDraftThinkingOptionId(
      targetModelId,
      targetModel,
      preferred?.thinkingByModel,
    ),
    modeId: resolveDraftModeId(preferred?.mode, nextEntry),
    providerOptions: preferred?.options ? { ...preferred.options } : {},
  };
}

function resolveAgentModelSelectionWithStagedSwitch(input: {
  models: AgentModelDefinition[] | null;
  agent: AgentControlsSlice;
  activeStagedSwitch: StagedProviderSwitch | null;
}) {
  const { models, agent, activeStagedSwitch } = input;
  return resolveAgentModelSelection({
    models,
    runtimeModelId: activeStagedSwitch ? null : agent?.runtimeModelId,
    configuredModelId: activeStagedSwitch ? activeStagedSwitch.model : agent?.model,
    runtimeThinkingOptionId: activeStagedSwitch ? null : agent?.runtimeThinkingOptionId,
    explicitThinkingOptionId: activeStagedSwitch
      ? activeStagedSwitch.thinkingOptionId
      : agent?.thinkingOptionId,
  });
}

function buildStagedDraftOptionsParams(input: {
  serverId: string;
  agentCwd: string | null | undefined;
  activeStagedSwitch: StagedProviderSwitch | null;
  getProvider: () => AgentProvider | null;
  modelId: string | null;
  thinkingOptionId: string | null;
}) {
  const { serverId, agentCwd, activeStagedSwitch, getProvider, modelId, thinkingOptionId } = input;
  return {
    serverId: activeStagedSwitch ? serverId : null,
    provider: activeStagedSwitch ? activeStagedSwitch.provider : null,
    getProvider,
    cwd: agentCwd,
    modeId: activeStagedSwitch?.modeId ?? null,
    modelId,
    thinkingOptionId,
    initialOptions: activeStagedSwitch?.providerOptions,
  };
}

function resolveAgentOptionControlsForComposer(input: {
  activeStagedSwitch: StagedProviderSwitch | null;
  stagedControls: ComposerOptionControls | null | undefined;
  liveOptionControls: ComposerOptionControls;
  onSetOption: (key: string, value: unknown) => void;
}): ComposerOptionControls {
  const { activeStagedSwitch, stagedControls, liveOptionControls, onSetOption } = input;
  if (!activeStagedSwitch) {
    return liveOptionControls;
  }
  if (stagedControls) {
    return { ...stagedControls, onSetOption };
  }
  return { controls: [], options: activeStagedSwitch.providerOptions, onSetOption };
}

function resolveControlledAgentControlsProps(input: {
  effectiveProvider: string | undefined;
  liveProvider: string;
  selectedModelId: string | null;
  selectedThinkingId: string | null;
  thinkingOptions: AgentControlOption[];
  supportsProviderSwitching: boolean;
  handleSelectProviderAndModel: (provider: string, modelId: string) => void;
  snapshotIsLoading: boolean;
  selectedProviderIsLoading: boolean;
}) {
  return {
    provider: input.effectiveProvider ?? input.liveProvider,
    selectedModelId: input.selectedModelId ?? undefined,
    selectedThinkingOptionId: input.selectedThinkingId ?? undefined,
    thinkingOptions: input.thinkingOptions.length > 0 ? input.thinkingOptions : undefined,
    onSelectProviderAndModel: input.supportsProviderSwitching
      ? input.handleSelectProviderAndModel
      : undefined,
    isModelLoading: input.snapshotIsLoading || input.selectedProviderIsLoading,
  };
}

export const AgentControls = memo(function AgentControls({
  showToolbar,
  agentId,
  serverId,
  onDropdownClose,
  isCompactLayout,
}: AgentControlsProps) {
  const { preferences, updatePreferences } = useFormPreferences();
  const agent = useSessionStore(
    useShallow((state) => selectAgentControlsSlice(state, serverId, agentId)),
  );
  const client = useSessionStore((state) => state.sessions[serverId]?.client ?? null);
  const supportsProviderSwitching = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.providerSwitching === true,
  );
  const rawStagedSwitch = useStagedProviderSwitch(serverId, agentId);
  const activeStagedSwitch = resolveActiveStagedSwitch(
    supportsProviderSwitching,
    rawStagedSwitch,
    agent?.provider,
  );
  const toast = useToast();
  const liveModeControl = useLiveAgentModeControl(serverId, agentId);

  const {
    entries: snapshotEntries,
    isLoading: snapshotIsLoading,
    isRefreshing: snapshotIsRefreshing,
    refresh: refreshSnapshot,
    refetchIfStale: refetchSnapshotIfStale,
  } = useProvidersSnapshot(serverId, { cwd: agent?.cwd });

  const stagedProvider = activeStagedSwitch ? activeStagedSwitch.provider : null;
  const effectiveProvider = stagedProvider ?? agent?.provider;
  const stagedProviderRef = useRef<AgentProvider | null>(stagedProvider);
  stagedProviderRef.current = stagedProvider;

  const snapshotSelectedEntry = useMemo(
    () => resolveProviderSnapshotEntry(snapshotEntries, effectiveProvider),
    [snapshotEntries, effectiveProvider],
  );

  const models = filterSelectableModels(snapshotSelectedEntry?.models ?? null);
  const selectedProviderIsLoading = snapshotSelectedEntry?.status === "loading";

  const agentProviderDefinitions = useMemo(
    () => buildAgentProviderDefinitions(effectiveProvider, snapshotEntries),
    [effectiveProvider, snapshotEntries],
  );

  const agentProviderModels = useMemo(
    () => buildAgentProviderModels(effectiveProvider, models),
    [effectiveProvider, models],
  );
  const agentModelSelectorProviders = useMemo(() => {
    if (supportsProviderSwitching && snapshotEntries && snapshotEntries.length > 0) {
      const selectable = buildSelectableProviderSelectorProviders(snapshotEntries, {
        selectedProvider: effectiveProvider ?? null,
      });
      if (selectable.length > 0) return selectable;
    }
    if (snapshotSelectedEntry) {
      return [buildSelectorProvider(snapshotSelectedEntry)];
    }
    return buildProviderSelectorProviders({
      providerDefinitions: agentProviderDefinitions,
      modelsByProvider: agentProviderModels,
    });
  }, [
    agentProviderDefinitions,
    agentProviderModels,
    effectiveProvider,
    snapshotEntries,
    snapshotSelectedEntry,
    supportsProviderSwitching,
  ]);

  const modelSelection = resolveAgentModelSelectionWithStagedSwitch({
    models,
    agent,
    activeStagedSwitch,
  });

  const modelOptions = useMemo<AgentControlOption[]>(() => {
    return (models ?? []).map((model) => ({ id: model.id, label: model.label }));
  }, [models]);

  const thinkingOptions = useMemo<AgentControlOption[]>(() => {
    return (modelSelection.thinkingOptions ?? []).map((option) => ({
      id: option.id,
      label: formatThinkingOptionLabel(option),
    }));
  }, [modelSelection.thinkingOptions]);

  const agentProvider = agent?.provider;
  const activeModelId = modelSelection.activeModelId;

  const stagedModeOptions = useMemo<AgentMode[]>(() => {
    if (!activeStagedSwitch || !snapshotSelectedEntry?.modes) return [];
    return snapshotSelectedEntry.modes.map((mode) => ({
      id: mode.id,
      label: mode.label,
      description: mode.description ?? "",
    }));
  }, [activeStagedSwitch, snapshotSelectedEntry?.modes]);

  const handleSelectStagedMode = useCallback(
    (modeId: string) => {
      useStagedProviderSwitchStore.getState().patch(serverId, agentId, (current) => ({
        ...current,
        modeId,
      }));
    },
    [agentId, serverId],
  );

  const modeControl = useMemo<AgentModeControlValue | null>(() => {
    if (!activeStagedSwitch) return liveModeControl;
    if (stagedModeOptions.length === 0) return null;
    return {
      provider: activeStagedSwitch.provider,
      providerDefinitions: agentProviderDefinitions,
      modeOptions: stagedModeOptions,
      selectedModeId:
        activeStagedSwitch.modeId ??
        snapshotSelectedEntry?.defaultModeId ??
        stagedModeOptions[0]?.id ??
        null,
      onSelectMode: handleSelectStagedMode,
      disabled: !client,
    };
  }, [
    activeStagedSwitch,
    agentProviderDefinitions,
    client,
    handleSelectStagedMode,
    liveModeControl,
    snapshotSelectedEntry?.defaultModeId,
    stagedModeOptions,
  ]);
  const commandCenterModes = toCommandCenterModes(modeControl);
  const modeProviderDefinitions = getModeProviderDefinitions(modeControl);

  const getStagedProvider = useCallback(() => stagedProviderRef.current, []);
  const stagedDraftOptions = useDraftProviderOptions(
    buildStagedDraftOptionsParams({
      serverId,
      agentCwd: agent?.cwd,
      activeStagedSwitch,
      getProvider: getStagedProvider,
      modelId: modelSelection.activeModelId,
      thinkingOptionId: modelSelection.selectedThinkingId,
    }),
  );

  const applyLiveModel = useCallback(
    (modelId: string) => {
      if (!client || !agentProvider) {
        return;
      }
      const persistModel = () =>
        updatePreferences((current) =>
          mergeProviderPreferences({
            preferences: current,
            provider: agentProvider,
            updates: { model: modelId },
          }),
        );
      void setLiveAgentModel({
        serverId,
        agentId,
        modelId,
        expectedProvider: agentProvider,
      })
        .then((applied) => (applied ? persistModel() : undefined))
        .catch((error) => {
          console.warn("[AgentControls] setAgentModel or persist preference failed", error);
          toast.error(toErrorMessage(error));
        });
    },
    [agentId, agentProvider, client, serverId, toast, updatePreferences],
  );

  const handleSelectModel = useCallback(
    (modelId: string) => {
      if (activeStagedSwitch) {
        const nextModel = models?.find((candidate) => candidate.id === modelId);
        const preferredThinking =
          preferences.providerPreferences?.[activeStagedSwitch.provider]?.thinkingByModel?.[
            modelId
          ];
        const nextThinking =
          preferredThinking ??
          nextModel?.defaultThinkingOptionId ??
          nextModel?.thinkingOptions?.[0]?.id ??
          null;
        useStagedProviderSwitchStore.getState().patch(serverId, agentId, (current) => ({
          ...current,
          model: modelId,
          thinkingOptionId: nextThinking,
        }));
        return;
      }
      applyLiveModel(modelId);
    },
    [
      activeStagedSwitch,
      agentId,
      applyLiveModel,
      models,
      preferences.providerPreferences,
      serverId,
    ],
  );

  const handleSelectProviderAndModel = useCallback(
    (nextProvider: string, modelId: string) => {
      if (!agentProvider) return;
      if (nextProvider === agentProvider && !isStagedProviderSwitchInFlight(serverId, agentId)) {
        clearStagedProviderSwitch(serverId, agentId);
        const liveModelId = agent?.runtimeModelId ?? agent?.model ?? null;
        if (modelId && modelId !== liveModelId) {
          applyLiveModel(modelId);
        }
        return;
      }
      if (!supportsProviderSwitching) return;
      useStagedProviderSwitchStore.getState().stage(
        serverId,
        agentId,
        buildStagedProviderSwitchDraft({
          nextProvider,
          modelId,
          snapshotEntries,
          providerPreferences: preferences.providerPreferences,
        }),
      );
    },
    [
      agent?.model,
      agent?.runtimeModelId,
      agentId,
      agentProvider,
      applyLiveModel,
      preferences.providerPreferences,
      serverId,
      snapshotEntries,
      supportsProviderSwitching,
    ],
  );

  const handleSelectCommandCenterModel = useCallback(
    (provider: AgentProvider, modelId: string) => {
      if (supportsProviderSwitching) {
        handleSelectProviderAndModel(provider, modelId);
        return;
      }
      handleSelectModel(modelId);
    },
    [handleSelectModel, handleSelectProviderAndModel, supportsProviderSwitching],
  );

  const handleStageAgentProfileSwitch = useCallback(
    (resolved: MaterializedAgentProfile, options: { adoptProfile: boolean }) => {
      if (!supportsProviderSwitching) return;
      const nextEntry = resolveProviderSnapshotEntry(snapshotEntries, resolved.provider);
      const modeIds = resolveSnapshotModeIds(nextEntry);
      const validModeId =
        resolved.modeId && (!modeIds || modeIds.includes(resolved.modeId))
          ? resolved.modeId
          : (nextEntry?.defaultModeId ?? nextEntry?.modes?.[0]?.id ?? null);
      useStagedProviderSwitchStore.getState().stage(serverId, agentId, {
        provider: resolved.provider,
        model: resolved.modelId ?? null,
        modeId: validModeId,
        thinkingOptionId: resolved.thinkingOptionId ?? null,
        providerOptions: resolved.options ? { ...resolved.options } : {},
        profileId: options.adoptProfile ? resolved.profileId || null : null,
      });
      stagedDraftOptions.applyProfile({
        provider: resolved.provider,
        options: resolved.options ?? {},
      });
    },
    [agentId, serverId, snapshotEntries, stagedDraftOptions, supportsProviderSwitching],
  );

  const handleClearStagedSwitchOnProfile = useCallback(() => {
    clearStagedProviderSwitch(serverId, agentId);
  }, [agentId, serverId]);

  const profileProviders = useMemo(() => {
    if (supportsProviderSwitching) {
      return agentModelSelectorProviders.map((entry) => entry.id);
    }
    return agentProvider ? [agentProvider] : [];
  }, [agentModelSelectorProviders, agentProvider, supportsProviderSwitching]);
  const liveSnapshotEntry = useMemo(
    () => resolveProviderSnapshotEntry(snapshotEntries, agentProvider),
    [snapshotEntries, agentProvider],
  );
  const profileModeIds = useMemo(
    () => resolveSnapshotModeIds(liveSnapshotEntry),
    [liveSnapshotEntry],
  );
  const profileTarget = useMemo<AgentProfileApplyTarget>(
    () => ({
      kind: "agent",
      agentId,
      availableModeIds: profileModeIds,
      currentProvider: agentProvider,
      isSwitchInFlight: () => isStagedProviderSwitchInFlight(serverId, agentId),
      onApplySameProvider: handleClearStagedSwitchOnProfile,
      onStageProviderSwitch: supportsProviderSwitching ? handleStageAgentProfileSwitch : undefined,
    }),
    [
      agentId,
      agentProvider,
      handleClearStagedSwitchOnProfile,
      handleStageAgentProfileSwitch,
      profileModeIds,
      serverId,
      supportsProviderSwitching,
    ],
  );
  const activeProfile = useActiveAgentProfile({
    serverId,
    stored: agent?.profile,
    profileId: activeStagedSwitch?.profileId,
  });
  const agentProfiles = useAgentProfilePicker({
    serverId,
    availableProviders: profileProviders,
    activeProfileId: resolveActiveProfileId(activeProfile),
    target: profileTarget,
  });
  const handleEditAgentProfiles = useEditAgentProfilesNavigation(serverId, agentProfiles !== null);
  const profileEditor = useAgentProfileEditor(serverId);
  const profileActions = resolveAgentProfileEditorActions(agentProfiles !== null, profileEditor);

  const handleSelectThinkingOption = useCallback(
    (thinkingOptionId: string) => {
      if (activeStagedSwitch) {
        useStagedProviderSwitchStore.getState().patch(serverId, agentId, (current) => ({
          ...current,
          thinkingOptionId,
        }));
        return;
      }
      if (!client || !agentProvider) {
        return;
      }
      if (activeModelId) {
        void updatePreferences((current) =>
          mergeProviderPreferences({
            preferences: current,
            provider: agentProvider,
            updates: {
              model: activeModelId,
              thinkingByModel: {
                [activeModelId]: thinkingOptionId,
              },
            },
          }),
        ).catch((error) => {
          console.warn("[AgentControls] persist thinking preference failed", error);
        });
      }
      void setLiveAgentThinkingOption({
        serverId,
        agentId,
        thinkingOptionId,
        expectedProvider: agentProvider,
      })
        .then((notice) => showProviderNoticeToast(toast, notice))
        .catch((error) => {
          console.warn("[AgentControls] setAgentThinkingOption failed", error);
          toast.error(toErrorMessage(error));
        });
    },
    [
      activeModelId,
      activeStagedSwitch,
      agentId,
      agentProvider,
      client,
      serverId,
      toast,
      updatePreferences,
    ],
  );

  const handleSetOption = useCallback(
    (key: string, value: unknown) => {
      if (activeStagedSwitch) {
        stagedDraftOptions.setOption(key, value);
        useStagedProviderSwitchStore.getState().patch(serverId, agentId, (current) => ({
          ...current,
          providerOptions: { ...current.providerOptions, [key]: value },
        }));
        return;
      }
      if (!client || !agentProvider) {
        return;
      }
      void updatePreferences((current) =>
        mergeProviderPreferences({
          preferences: current,
          provider: agentProvider,
          updates: {
            options: {
              [key]: value,
            },
          },
        }),
      ).catch((error) => {
        console.warn("[AgentControls] persist option preference failed", error);
      });
      void setLiveAgentOptions({
        serverId,
        agentId,
        patch: { [key]: value },
        expectedProvider: agentProvider,
      })
        .then((notice) => showProviderNoticeToast(toast, notice))
        .catch((error) => {
          console.warn("[AgentControls] setAgentOptions failed", error);
          toast.error(toErrorMessage(error));
        });
    },
    [
      activeStagedSwitch,
      agentId,
      agentProvider,
      client,
      serverId,
      stagedDraftOptions,
      toast,
      updatePreferences,
    ],
  );

  const liveOptionControls = useAgentOptionControls(agent, handleSetOption);
  const agentOptionControls = useMemo<ComposerOptionControls>(
    () =>
      resolveAgentOptionControlsForComposer({
        activeStagedSwitch,
        stagedControls: stagedDraftOptions.optionControls,
        liveOptionControls,
        onSetOption: handleSetOption,
      }),
    [activeStagedSwitch, handleSetOption, liveOptionControls, stagedDraftOptions.optionControls],
  );

  // The agent's composer exists apart from this component; while this is mounted, prompt
  // commands go through the input the user is typing in.
  const composer = useMemo(() => agentComposer(serverId, agentId), [agentId, serverId]);
  const composerInput = useComposerInput();
  useEffect(
    () =>
      composerInput
        ? composer.attachInput({
            isLive: composerInput.isLive,
            setText: composerInput.setText,
            insertText: composerInput.insertText,
            isRevealed: composerInput.isRevealed,
            focus: composerInput.focus,
          })
        : undefined,
    [composer, composerInput],
  );

  const commandCenterControls = useMemo<AgentControlCommandCenterSource>(
    () => ({
      serverId,
      ownerKey: agentId,
      provider: effectiveProvider,
      providerDefinitions: modeProviderDefinitions,
      profiles: agentProfiles,
      models: {
        providers: agentModelSelectorProviders,
        selectedProvider: effectiveProvider,
        selectedModelId: activeModelId,
        select: handleSelectCommandCenterModel,
      },
      thinking: {
        options: modelSelection.thinkingOptions,
        selectedId: modelSelection.selectedThinkingId,
        select: handleSelectThinkingOption,
      },
      modes: commandCenterModes,
      optionControls: client ? agentOptionControls : null,
    }),
    [
      activeModelId,
      agentOptionControls,
      agentProfiles,
      client,
      agentId,
      agentModelSelectorProviders,
      effectiveProvider,
      commandCenterModes,
      handleSelectCommandCenterModel,
      handleSelectThinkingOption,
      modeProviderDefinitions,
      modelSelection.selectedThinkingId,
      modelSelection.thinkingOptions,
      serverId,
    ],
  );

  const commandCenterRegistration = (
    <AgentControlCommandCenterRegistration
      sourceId={`agent:${serverId}:${agentId}`}
      enabled={Boolean(client)}
      controls={commandCenterControls}
    />
  );

  const handleModelSelectorOpen = useCallback(() => {
    refetchSnapshotIfStale(supportsProviderSwitching ? undefined : effectiveProvider);
  }, [effectiveProvider, refetchSnapshotIfStale, supportsProviderSwitching]);

  const handleRetryModelProvider = useCallback(
    (provider: AgentProvider) => {
      void refreshSnapshot([provider]);
    },
    [refreshSnapshot],
  );

  if (!agent) {
    return null;
  }

  const resolvedControlProps = resolveControlledAgentControlsProps({
    effectiveProvider,
    liveProvider: agent.provider,
    selectedModelId: modelSelection.activeModelId,
    selectedThinkingId: modelSelection.selectedThinkingId,
    thinkingOptions,
    supportsProviderSwitching,
    handleSelectProviderAndModel,
    snapshotIsLoading,
    selectedProviderIsLoading,
  });

  return (
    <ComposerModelProvider value={composer}>
      {commandCenterRegistration}
      {showToolbar ? (
        <>
          {profileEditor.element}
          <ControlledAgentControls
            {...resolvedControlProps}
            modelSelectorProviders={agentModelSelectorProviders}
            modelOptions={modelOptions}
            onSelectModel={handleSelectModel}
            activeProfile={activeProfile}
            agentProfiles={agentProfiles}
            onApplyAgentProfile={agentProfiles?.applyProfile}
            onEditAgentProfiles={handleEditAgentProfiles}
            onCreateAgentProfile={profileActions.create}
            onEditAgentProfile={profileActions.edit}
            onSelectThinkingOption={handleSelectThinkingOption}
            optionControls={agentOptionControls}
            onModelSelectorOpen={handleModelSelectorOpen}
            onRetryModelProvider={handleRetryModelProvider}
            isRetryingModelProvider={snapshotIsRefreshing}
            onDropdownClose={onDropdownClose}
            disabled={!client}
            modeControl={modeControl}
            modelSelectorServerId={serverId}
            isCompactLayout={isCompactLayout}
          />
        </>
      ) : null}
    </ComposerModelProvider>
  );
});

export function DraftAgentControls({
  showToolbar,
  draftId,
  serverId,
  providerDefinitions,
  selectedProvider,
  modeOptions,
  selectedMode,
  onSelectMode,
  models,
  selectedModel,
  effectiveModelId,
  onSelectModel,
  isModelLoading: _isModelLoading,
  modelSelectorProviders,
  isAllModelsLoading,
  onSelectProviderAndModel,
  thinkingOptions,
  selectedThinkingOptionId,
  onSelectThinkingOption,
  selectedProfileId = "",
  onApplyAgentProfile,
  optionControls,
  options,
  onSetOption,
  onDropdownClose,
  onModelSelectorOpen,
  onRetryModelProvider,
  isRetryingModelProvider = false,
  disabled = false,
  modelSelectorServerId = null,
  isCompactLayout,
  context = "draft",
  metadata,
  onSetMetadata,
}: DraftAgentControlsProps & { draftId: string; serverId: string; showToolbar: boolean }) {
  const mappedThinkingOptions = useMemo<AgentControlOption[]>(() => {
    return toThinkingControlOptions(thinkingOptions);
  }, [thinkingOptions]);

  const effectiveSelectedThinkingOption = selectedThinkingOptionId || mappedThinkingOptions[0]?.id;

  const modelOptions = useMemo<AgentControlOption[]>(
    () =>
      models.map((model) => ({
        id: model.id,
        label: model.label,
      })),
    [models],
  );

  // The draft form is the one surface that can switch provider, so every profile
  // the host can actually run is offered here.
  const profileProviders = useMemo(
    () => modelSelectorProviders.map((entry) => entry.id),
    [modelSelectorProviders],
  );
  const profileTarget = useMemo<AgentProfileApplyTarget>(
    () => ({
      kind: "draft",
      controls: {
        applyProfile: onApplyAgentProfile,
      },
    }),
    [onApplyAgentProfile],
  );
  const activeProfile = useActiveAgentProfile({
    serverId: modelSelectorServerId,
    profileId: selectedProfileId,
  });
  const agentProfiles = useAgentProfilePicker({
    serverId: modelSelectorServerId,
    availableProviders: profileProviders,
    activeProfileId: activeProfile?.id ?? null,
    target: profileTarget,
  });
  const handleEditAgentProfiles = useEditAgentProfilesNavigation(
    modelSelectorServerId,
    agentProfiles !== null,
  );
  const profileEditor = useAgentProfileEditor(modelSelectorServerId);
  const profileActions = resolveAgentProfileEditorActions(agentProfiles !== null, profileEditor);

  const modeControl = useMemo<AgentModeControlValue | null>(
    () =>
      selectedProvider && modeOptions.length > 0
        ? {
            provider: selectedProvider,
            providerDefinitions,
            modeOptions,
            selectedModeId: selectedMode,
            onSelectMode,
            disabled,
          }
        : null,
    [selectedProvider, providerDefinitions, modeOptions, selectedMode, onSelectMode, disabled],
  );

  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const isLocked = useCallback(() => disabledRef.current, []);
  const composerAgent = useMemo(
    () =>
      draftComposerAgent({
        context,
        disabled,
        isLocked,
        selectedProvider,
        selectedModel,
        selectedMode,
        thinking: effectiveSelectedThinkingOption ?? null,
        options,
        metadata,
        onSelectProviderAndModel,
        onSelectModel,
        onSelectMode,
        onSelectThinkingOption,
        onSetOption,
        onSetMetadata,
      }),
    [
      context,
      disabled,
      isLocked,
      effectiveSelectedThinkingOption,
      metadata,
      onSelectMode,
      onSelectModel,
      onSelectProviderAndModel,
      onSelectThinkingOption,
      onSetMetadata,
      onSetOption,
      options,
      selectedMode,
      selectedModel,
      selectedProvider,
    ],
  );

  const composerInput = useComposerInput();
  const composerModel = useMemo(
    () =>
      composerInput
        ? composerModelFromHalves({ agent: composerAgent, input: composerInput })
        : null,
    [composerAgent, composerInput],
  );

  const commandCenterControls = useMemo<AgentControlCommandCenterSource>(
    () => ({
      serverId,
      ownerKey: draftId,
      provider: selectedProvider,
      providerDefinitions,
      profiles: agentProfiles,
      models: {
        providers: modelSelectorProviders,
        selectedProvider,
        selectedModelId: effectiveModelId,
        select: (provider, modelId) => {
          onSelectProviderAndModel(provider, modelId);
        },
      },
      thinking: {
        options: thinkingOptions,
        selectedId: selectedThinkingOptionId,
        select: onSelectThinkingOption,
      },
      modes: toCommandCenterModes(modeControl),
      optionControls: optionControls ?? null,
    }),
    [
      serverId,
      draftId,
      selectedProvider,
      providerDefinitions,
      agentProfiles,
      modelSelectorProviders,
      effectiveModelId,
      onSelectProviderAndModel,
      thinkingOptions,
      selectedThinkingOptionId,
      onSelectThinkingOption,
      modeControl,
      optionControls,
    ],
  );

  return (
    <ComposerAgentProvider value={composerAgent}>
      <ComposerModelProvider value={composerModel}>
        <AgentControlCommandCenterRegistration
          sourceId={`draft:${serverId}:${draftId}`}
          enabled={!disabled}
          controls={commandCenterControls}
        />
        {showToolbar ? (
          <>
            {profileEditor.element}
            <ControlledAgentControls
              provider={selectedProvider ?? ""}
              modelSelectorProviders={modelSelectorProviders}
              modelOptions={modelOptions}
              selectedModelId={selectedModel}
              onSelectModel={onSelectModel}
              onSelectProviderAndModel={onSelectProviderAndModel}
              isModelLoading={isAllModelsLoading}
              activeProfile={activeProfile}
              agentProfiles={agentProfiles}
              onApplyAgentProfile={agentProfiles?.applyProfile}
              onEditAgentProfiles={handleEditAgentProfiles}
              onCreateAgentProfile={profileActions.create}
              onEditAgentProfile={profileActions.edit}
              thinkingOptions={mappedThinkingOptions.length > 0 ? mappedThinkingOptions : undefined}
              selectedThinkingOptionId={effectiveSelectedThinkingOption}
              onSelectThinkingOption={onSelectThinkingOption}
              optionControls={optionControls}
              onDropdownClose={onDropdownClose}
              onModelSelectorOpen={onModelSelectorOpen}
              onRetryModelProvider={onRetryModelProvider}
              isRetryingModelProvider={isRetryingModelProvider}
              disabled={disabled}
              modeControl={modeControl}
              modelSelectorServerId={modelSelectorServerId}
              isCompactLayout={isCompactLayout}
            />
          </>
        ) : null}
      </ComposerModelProvider>
    </ComposerAgentProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: TOOLBAR_CONTROL_GAP,
    // Clips pickers that run out of room.
    overflow: "hidden",
  },
  modelControl: {
    minWidth: 0,
    flexShrink: 1,
  },
  modeIconBadge: {
    ...toolbarSlot(),
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 0,
    flexShrink: 0,
    backgroundColor: "transparent",
    borderRadius: theme.borderRadius.full,
  },
}));
