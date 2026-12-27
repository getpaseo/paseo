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
import { useSelectedModelLabels } from "@/components/model-browser";
import {
  buildProviderSelectorProviders,
  buildSelectableProviderSelectorProviders,
  buildSelectorProvider,
  resolveSingleProviderSelectedModelLabel,
  type ProviderSelectorProvider,
} from "@/provider-selection/provider-selection";
import {
  filterSelectableModels,
  resolveProviderSnapshotEntry,
} from "@/provider-selection/model-catalog";
import { useSessionStore } from "@/stores/session-store";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useDraftProviderOptions } from "@/hooks/use-draft-provider-options";
import { useKeyedState } from "@/hooks/use-keyed-state";
import { AfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { buildComposerTargetKey } from "@/composer/target-key";
import {
  clearStagedProviderSwitch,
  isStagedProviderSwitchInFlight,
  type SwitchDraft,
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
  ProviderSnapshotEntry,
  AgentMode,
  AgentModelDefinition,
  AgentProvider,
} from "@getpaseo/protocol/agent-types";
import type { AgentProviderDefinition } from "@getpaseo/protocol/provider-manifest";
import {
  getAgentControlHintKey,
  resolveAgentModelSelection,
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
import { AgentSettingsDrawer } from "@/composer/agent-controls/agent-settings-drawer";
import {
  CompactModelSheetShell,
  selectAvailableModelProviders,
  type CompactModelSheetRenderState,
} from "@/composer/agent-controls/model-sheet";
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
  /** The agent or draft these controls configure; open menus and sheets belong to it. */
  targetKey: string;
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

function resolveStagedProfileId(
  resolved: MaterializedAgentProfile,
  adoptProfile: boolean,
): string | undefined {
  if (!adoptProfile) return undefined;
  return resolved.profileId || undefined;
}

function useControlsActiveProfile(input: {
  serverId: string;
  agent: { profile?: AgentProfileRef } | null | undefined;
  activeStagedSwitch: { profileId?: string | null } | null | undefined;
}): ResolvedAgentProfile | null {
  return useActiveAgentProfile({
    serverId: input.serverId,
    stored: input.agent?.profile,
    profileId: input.activeStagedSwitch?.profileId,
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

function useAgentThinkingControl({
  thinkingOptions,
  selectedThinkingOptionId,
  onSelectThinkingOption,
}: {
  thinkingOptions: AgentControlOption[] | undefined;
  selectedThinkingOptionId: string | undefined;
  onSelectThinkingOption: ((thinkingOptionId: string) => void) | undefined;
}): AgentThinkingControl | null {
  const { t } = useTranslation();
  const formattedThinkingOptions = useMemo(
    () => toThinkingControlOptions(thinkingOptions),
    [thinkingOptions],
  );
  const displayThinking = findOptionLabel(
    formattedThinkingOptions,
    selectedThinkingOptionId,
    formattedThinkingOptions[0]?.label ?? t("agentControls.thinking.unknown"),
  );
  return useMemo<AgentThinkingControl | null>(
    () =>
      onSelectThinkingOption && formattedThinkingOptions.length > 0
        ? {
            options: formattedThinkingOptions,
            selectedId: selectedThinkingOptionId,
            onSelect: onSelectThinkingOption,
            displayLabel: displayThinking,
          }
        : null,
    [displayThinking, formattedThinkingOptions, onSelectThinkingOption, selectedThinkingOptionId],
  );
}

interface AgentThinkingControl {
  options: AgentControlOption[];
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  displayLabel: string;
}

interface AgentSettingsSheetDrawerProps {
  targetKey: string;
  sheet: CompactModelSheetRenderState;
  providers: ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  selectedModelLabel: string;
  canSwitchProvider: boolean;
  serverId: string | null;
  disabled: boolean;
  thinking: AgentThinkingControl | null;
  optionControls: ComposerOptionControls | undefined;
  modeControl: AgentModeControlValue | null;
  presentation: ComposerControlPresentation;
  activeProfileName: string | null;
  profiles: AgentProfilePicker | null;
  onSelectModel: ((modelId: string) => void) | undefined;
  onSelectProviderAndModel: ((provider: string, modelId: string) => void) | undefined;
  onApplyProfile?: (profileId: string) => void;
  onEditProfiles?: () => void;
  onCreateProfile?: (seed: AgentProfileSeed) => Promise<AgentProfile | null> | void;
  onEditProfile?: (profileId: string) => void;
  onRetryProvider?: (provider: AgentProvider) => void;
  isRetryingProvider: boolean;
}

/**
 * Shared lazy sheet drawer body used by both live compact controls and controlled/draft compact
 * controls. Mounts only while the sheet is open or dismissing so bridge, sheet items, and plugin
 * controls stay out of the closed render path.
 */
function AgentSettingsSheetDrawer({
  targetKey,
  sheet,
  providers,
  selectedProvider,
  selectedModel,
  selectedModelLabel,
  canSwitchProvider,
  serverId,
  disabled,
  thinking,
  optionControls,
  modeControl,
  presentation,
  activeProfileName,
  profiles,
  onSelectModel,
  onSelectProviderAndModel,
  onApplyProfile,
  onEditProfiles,
  onCreateProfile,
  onEditProfile,
  onRetryProvider,
  isRetryingProvider,
}: AgentSettingsSheetDrawerProps) {
  const sheetBridge = useComposerSheetBridge();
  const items = useAgentControlItems({
    surface: "sheet",
    presentation,
    thinking,
    optionControls,
  });
  const sheetControls = useMemo<AgentSheetControls>(
    () => ({
      thinkingItems: items.thinking,
      featureItems: items.features,
      modeControl,
    }),
    [items.features, items.thinking, modeControl],
  );
  const pluginItems = useMemo(
    () => <PluginComposerItems serverId={serverId} surface="sheet" />,
    [serverId],
  );
  const availableProviders = useMemo(
    () => selectAvailableModelProviders(providers, selectedProvider, canSwitchProvider),
    [canSwitchProvider, providers, selectedProvider],
  );
  const handleSheetModelSelect = useCallback(
    (nextProviderId: string, modelId: string) => {
      pickSheetModel({
        nextProviderId,
        modelId,
        onSelectProviderAndModel: canSwitchProvider ? onSelectProviderAndModel : undefined,
        onSelectModel,
      });
    },
    [canSwitchProvider, onSelectModel, onSelectProviderAndModel],
  );

  return (
    <AgentSettingsDrawer
      key={targetKey}
      visible={sheet.visible}
      onClose={sheet.onClose}
      onDismiss={sheet.onDismiss}
      toggleActionId={sheet.toggleActionId}
      contextBridge={sheetBridge}
      providers={availableProviders}
      selectedProvider={selectedProvider}
      selectedModel={selectedModel}
      selectedModelLabel={selectedModelLabel}
      canSwitchProvider={canSwitchProvider}
      serverId={serverId}
      disabled={disabled}
      controls={sheetControls}
      pluginItems={pluginItems}
      activeProfileName={activeProfileName}
      profiles={profiles}
      onSelect={handleSheetModelSelect}
      onApplyProfile={onApplyProfile}
      onEditProfiles={onEditProfiles}
      onCreateProfile={onCreateProfile}
      onEditProfile={onEditProfile}
      onRetryProvider={onRetryProvider}
      isRetryingProvider={isRetryingProvider}
    />
  );
}

function ControlledAgentControls({
  targetKey,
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
  const [activeSheet, setActiveSheet] = useKeyedState<ActiveSheet>(targetKey, null);
  const [openSelector, setOpenSelector] = useKeyedState<string | null>(targetKey, null);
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
    [controlPresence, minimumDensity, setActiveSheet, setOpenSelector, toolbarGeometry],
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

  const thinking = useAgentThinkingControl({
    thinkingOptions,
    selectedThinkingOptionId,
    onSelectThinkingOption,
  });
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
    [onDropdownClose, setOpenSelector],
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

  const handleOpenSheet = useCallback(
    (sheet: Exclude<ActiveSheet, null>) => {
      Keyboard.dismiss();
      setActiveSheet(sheet);
    },
    [setActiveSheet],
  );

  const handleCloseSheet = useCallback(() => {
    setActiveSheet(null);
    if (!presentation.foldControls) onDropdownClose?.();
  }, [onDropdownClose, presentation.foldControls, setActiveSheet]);

  if (!hasAnyControl) {
    return null;
  }

  return (
    <ComposerControlLayoutProvider value={layoutContextValue}>
      <View
        style={styles.container}
        onLayout={handleLayout}
        testID="agent-controls-toolbar"
        dataSet={agentControlsToolbarDataSet}
      >
        {!presentation.foldControls ? (
          <DesktopAgentControlsContent
            targetKey={targetKey}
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
            targetKey={targetKey}
            provider={provider}
            selectedModelId={selectedModelId}
            thinking={thinking}
            optionControls={optionControls}
            presentation={presentation}
            effortKeys={effortKeys}
            onSelectModel={onSelectModel}
            onSelectProviderAndModel={onSelectProviderAndModel}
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
            modeControl={modeControl ?? null}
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
  targetKey: string;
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
  modeControl?: AgentModeControlValue | null;
  glyphs: ToolbarGlyphs;
  modelSelectorServerId: string | null;
}

interface DesktopAgentControlsContentProps extends AgentControlsContentProps {
  openSelector: string | null;
  handleSheetOpenChange: (id: string | null) => void;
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
    targetKey,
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
        key={targetKey}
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
            key={targetKey}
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

      {modeControl ? (
        <AgentModeControl key={targetKey} {...modeControl} onClose={onDropdownClose} />
      ) : null}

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

interface SheetAgentControlsContentProps {
  targetKey: string;
  provider: string;
  activeProfile: ResolvedAgentProfile | null;
  selectedModelId?: string;
  thinking: AgentThinkingControl | null;
  optionControls?: ComposerOptionControls;
  presentation: ComposerControlPresentation;
  effortKeys: ReturnType<typeof useShortcutKeys>;
  onSelectModel?: (modelId: string) => void;
  onSelectProviderAndModel?: (provider: string, modelId: string) => void;
  onApplyAgentProfile?: (profileId: string) => void;
  onEditAgentProfiles?: () => void;
  onCreateAgentProfile?: (seed: AgentProfileSeed) => Promise<AgentProfile | null> | void;
  onEditAgentProfile?: (profileId: string) => void;
  onDropdownClose?: () => void;
  onModelSelectorOpen?: () => void;
  onRetryModelProvider?: (provider: AgentProvider) => void;
  isRetryingModelProvider: boolean;
  agentProfiles: AgentProfilePicker | null;
  disabled: boolean;
  isModelLoading: boolean;
  canSelectModel: boolean;
  modelSelectorProviders: ProviderSelectorProvider[];
  modeControl: AgentModeControlValue | null;
  glyphs: ToolbarGlyphs;
  showLabels: boolean;
  modelSelectorServerId: string | null;
  canSwitchProvider: boolean;
}

function SheetAgentControlsContent(props: SheetAgentControlsContentProps) {
  const {
    targetKey,
    provider,
    selectedModelId,
    thinking,
    optionControls,
    presentation,
    effortKeys,
    onSelectModel,
    onSelectProviderAndModel,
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
    modeControl,
    glyphs,
    showLabels,
    modelSelectorServerId,
    canSwitchProvider,
  } = props;

  const availableProviders = useMemo(
    () => selectAvailableModelProviders(modelSelectorProviders, provider, canSwitchProvider),
    [canSwitchProvider, modelSelectorProviders, provider],
  );
  const labels = useSelectedModelLabels({
    providers: availableProviders,
    selectedProvider: provider,
    selectedModel: selectedModelId ?? "",
    isLoading: isModelLoading,
  });

  const activeProfileName = activeProfile?.name ?? null;

  const renderSheet = useCallback(
    (sheet: CompactModelSheetRenderState) =>
      sheet.isMounted ? (
        <AgentSettingsSheetDrawer
          targetKey={targetKey}
          sheet={sheet}
          providers={modelSelectorProviders}
          selectedProvider={provider}
          selectedModel={selectedModelId ?? ""}
          selectedModelLabel={labels.selectedModelLabel}
          canSwitchProvider={canSwitchProvider}
          serverId={modelSelectorServerId}
          disabled={disabled}
          thinking={thinking}
          optionControls={optionControls}
          modeControl={modeControl}
          presentation={presentation}
          activeProfileName={activeProfileName}
          profiles={agentProfiles}
          onSelectModel={onSelectModel}
          onSelectProviderAndModel={onSelectProviderAndModel}
          onApplyProfile={onApplyAgentProfile}
          onEditProfiles={onEditAgentProfiles}
          onCreateProfile={onCreateAgentProfile}
          onEditProfile={onEditAgentProfile}
          onRetryProvider={onRetryModelProvider}
          isRetryingProvider={isRetryingModelProvider}
        />
      ) : null,
    [
      activeProfileName,
      agentProfiles,
      canSwitchProvider,
      disabled,
      isRetryingModelProvider,
      labels.selectedModelLabel,
      modeControl,
      modelSelectorProviders,
      modelSelectorServerId,
      onApplyAgentProfile,
      onCreateAgentProfile,
      onEditAgentProfile,
      onEditAgentProfiles,
      onRetryModelProvider,
      onSelectModel,
      onSelectProviderAndModel,
      optionControls,
      presentation,
      provider,
      selectedModelId,
      targetKey,
      thinking,
    ],
  );

  return (
    <>
      <AgentProfileControl
        key={targetKey}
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
        <CompactModelSheetShell
          targetKey={targetKey}
          selectedProvider={provider}
          triggerLabel={labels.triggerLabel}
          selectedModelLabel={labels.selectedModelLabel}
          thinkingLabel={thinking ? thinking.displayLabel : null}
          effortKeys={effortKeys}
          onOpen={onModelSelectorOpen}
          onClose={onDropdownClose}
          disabled={disabled}
          serverId={modelSelectorServerId}
          glyphs={glyphs}
          showLabels={showLabels}
          renderSheet={renderSheet}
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

function useStagedOptionControls(input: {
  serverId: string;
  draft: SwitchDraft | null;
  cwd: string | null | undefined;
  modelId: string | null;
  thinkingOptionId: string | null;
}): ComposerOptionControls | null {
  const { serverId, draft, cwd, modelId, thinkingOptionId } = input;
  const provider = draft?.provider ?? null;
  const getProvider = useCallback(() => provider, [provider]);
  const { optionControls, shownOptions, setOption } = useDraftProviderOptions({
    serverId: draft ? serverId : null,
    provider,
    getProvider,
    cwd,
    modeId: draft?.modeId,
    modelId,
    thinkingOptionId,
    model: draft?.options,
  });
  return useMemo(() => {
    if (!draft) return null;
    return optionControls ?? { controls: [], options: shownOptions, onSetOption: setOption };
  }, [draft, optionControls, shownOptions, setOption]);
}

function resolveActiveStagedSwitch(
  supportsProviderSwitching: boolean,
  rawStagedSwitch: SwitchDraft | null,
  liveProvider: string | undefined,
): SwitchDraft | null {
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
}) {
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
    remembered: preferred?.options ?? {},
  };
}

function resolveAgentModelSelectionWithStagedSwitch(input: {
  models: AgentModelDefinition[] | null;
  agent: AgentControlsSlice;
  activeStagedSwitch: SwitchDraft | null;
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

interface AgentControlTriggerData {
  agent: NonNullable<AgentControlsSlice>;
  client: ReturnType<typeof useSessionStore.getState>["sessions"][string]["client"] | null;
  supportsProviderSwitching: boolean;
  activeStagedSwitch: SwitchDraft | null;
  snapshotEntries: ReturnType<typeof useProvidersSnapshot>["entries"];
  snapshotIsLoading: boolean;
  snapshotIsRefreshing: boolean;
  refreshSnapshot: ReturnType<typeof useProvidersSnapshot>["refresh"];
  refetchSnapshotIfStale: ReturnType<typeof useProvidersSnapshot>["refetchIfStale"];
  effectiveProvider: string;
  snapshotSelectedEntry: ProviderSnapshotEntry | null;
  models: AgentModelDefinition[] | null;
  modelSelection: ReturnType<typeof resolveAgentModelSelection>;
  thinkingOptions: AgentControlOption[];
  isModelLoading: boolean;
}

function useAgentControlFullModel({
  serverId,
  agentId,
  triggerData,
}: {
  serverId: string;
  agentId: string;
  triggerData: AgentControlTriggerData;
}) {
  const {
    agent,
    client,
    supportsProviderSwitching,
    activeStagedSwitch,
    snapshotEntries,
    snapshotSelectedEntry,
    effectiveProvider,
    models,
    modelSelection,
  } = triggerData;
  const { preferences, updatePreferences } = useFormPreferences();
  const toast = useToast();
  const liveModeControl = useLiveAgentModeControl(serverId, agentId);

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
        selectedProvider: effectiveProvider,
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

  const modelOptions = useMemo<AgentControlOption[]>(
    () => (models ?? []).map((model) => ({ id: model.id, label: model.label })),
    [models],
  );

  const agentProvider = agent.provider;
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
      useStagedProviderSwitchStore.getState().patch(serverId, agentId, {
        modeId,
      });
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

  const stagedOptionControls = useStagedOptionControls({
    serverId,
    draft: activeStagedSwitch,
    cwd: agent.cwd,
    modelId: modelSelection.activeModelId,
    thinkingOptionId: modelSelection.selectedThinkingId,
  });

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
        useStagedProviderSwitchStore.getState().patch(serverId, agentId, {
          model: modelId,
          thinkingOptionId: nextThinking,
        });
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
        const liveModelId = agent.runtimeModelId ?? agent.model ?? null;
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
      agent.model,
      agent.runtimeModelId,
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
        profileId: resolveStagedProfileId(resolved, options.adoptProfile),
      });
    },
    [agentId, serverId, snapshotEntries, supportsProviderSwitching],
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
  const activeProfile = useControlsActiveProfile({ serverId, agent, activeStagedSwitch });
  const agentProfiles = useAgentProfilePicker({
    serverId,
    availableProviders: profileProviders,
    activeProfileId: resolveActiveProfileId(activeProfile),
    target: profileTarget,
  });
  const handleEditAgentProfiles = useEditAgentProfilesNavigation(serverId, agentProfiles !== null);

  const handleSelectThinkingOption = useCallback(
    (thinkingOptionId: string) => {
      if (activeStagedSwitch) {
        useStagedProviderSwitchStore.getState().patch(serverId, agentId, {
          thinkingOptionId,
        });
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
    [agentId, agentProvider, client, serverId, toast, updatePreferences],
  );

  const liveOptionControls = useAgentOptionControls(agent, handleSetOption);
  const agentOptionControls = stagedOptionControls ?? liveOptionControls;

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
      agentId,
      agentModelSelectorProviders,
      agentOptionControls,
      agentProfiles,
      client,
      commandCenterModes,
      effectiveProvider,
      handleSelectCommandCenterModel,
      handleSelectThinkingOption,
      modeProviderDefinitions,
      modelSelection.selectedThinkingId,
      modelSelection.thinkingOptions,
      serverId,
    ],
  );

  return {
    agentModelSelectorProviders,
    modelOptions,
    modeControl,
    agentOptionControls,
    activeProfile,
    agentProfiles,
    handleEditAgentProfiles,
    handleSelectModel,
    handleSelectProviderAndModel,
    handleSelectThinkingOption,
    commandCenterControls,
  };
}

interface CompactAgentControlsToolbarInputs {
  sheet: CompactModelSheetRenderState;
  presentation: ComposerControlPresentation;
  selectedModelLabel: string;
  onRetryModelProvider: (provider: AgentProvider) => void;
}

/**
 * Single deferred owner for compact live agent controls: mounts after workspace reveal (or
 * immediately when the user opens the sheet), runs `useAgentControlFullModel` once, serves
 * Command Center actions and keyboard shortcuts, and lazily mounts the shared drawer while open.
 */
function CompactAgentControlsDeferredHost({
  serverId,
  agentId,
  targetKey,
  triggerData,
  toolbar,
}: {
  serverId: string;
  agentId: string;
  targetKey: string;
  triggerData: AgentControlTriggerData;
  toolbar: CompactAgentControlsToolbarInputs | null;
}) {
  const full = useAgentControlFullModel({ serverId, agentId, triggerData });
  const profileEditor = useAgentProfileEditor(toolbar ? serverId : null, targetKey);
  const disabled = !triggerData.client;
  const thinking = useAgentThinkingControl({
    thinkingOptions: triggerData.thinkingOptions,
    selectedThinkingOptionId: triggerData.modelSelection.selectedThinkingId ?? undefined,
    onSelectThinkingOption: full.handleSelectThinkingOption,
  });
  useAgentModeCycleShortcut(toolbar ? full.modeControl : null);
  useEffortCycleShortcut(toolbar ? thinking : null, disabled);
  const profileActions = useMemo(
    () => resolveAgentProfileEditorActions(full.agentProfiles !== null, profileEditor),
    [full.agentProfiles, profileEditor],
  );

  return (
    <>
      {toolbar ? profileEditor.element : null}
      <AgentControlCommandCenterRegistration
        sourceId={`agent:${serverId}:${agentId}`}
        enabled={Boolean(triggerData.client)}
        controls={full.commandCenterControls}
      />
      {toolbar?.sheet.isMounted ? (
        <AgentSettingsSheetDrawer
          targetKey={targetKey}
          sheet={toolbar.sheet}
          providers={full.agentModelSelectorProviders}
          selectedProvider={triggerData.effectiveProvider}
          selectedModel={triggerData.modelSelection.activeModelId ?? ""}
          selectedModelLabel={toolbar.selectedModelLabel}
          canSwitchProvider={triggerData.supportsProviderSwitching}
          serverId={serverId}
          disabled={disabled}
          thinking={thinking}
          optionControls={full.agentOptionControls}
          modeControl={full.modeControl}
          presentation={toolbar.presentation}
          activeProfileName={full.activeProfile?.name ?? null}
          profiles={full.agentProfiles}
          onSelectModel={full.handleSelectModel}
          onSelectProviderAndModel={full.handleSelectProviderAndModel}
          onApplyProfile={full.agentProfiles?.applyProfile}
          onEditProfiles={full.handleEditAgentProfiles}
          onCreateProfile={profileActions.create}
          onEditProfile={profileActions.edit}
          onRetryProvider={toolbar.onRetryModelProvider}
          isRetryingProvider={triggerData.snapshotIsRefreshing}
        />
      ) : null}
    </>
  );
}

function CompactAgentControlsDeferredToolbarHost({
  serverId,
  agentId,
  targetKey,
  triggerData,
  sheet,
  presentation,
  selectedModelLabel,
  onRetryModelProvider,
}: {
  serverId: string;
  agentId: string;
  targetKey: string;
  triggerData: AgentControlTriggerData;
  sheet: CompactModelSheetRenderState;
  presentation: ComposerControlPresentation;
  selectedModelLabel: string;
  onRetryModelProvider: (provider: AgentProvider) => void;
}) {
  const toolbar = useMemo<CompactAgentControlsToolbarInputs>(
    () => ({ sheet, presentation, selectedModelLabel, onRetryModelProvider }),
    [onRetryModelProvider, presentation, selectedModelLabel, sheet],
  );
  return (
    <AfterWorkspaceSwitch key={targetKey} needed={sheet.isMounted}>
      <CompactAgentControlsDeferredHost
        serverId={serverId}
        agentId={agentId}
        targetKey={targetKey}
        triggerData={triggerData}
        toolbar={toolbar}
      />
    </AfterWorkspaceSwitch>
  );
}

const COMPACT_DENSITY_CONTROLS_BASE = {
  hasModel: true,
  hasThinking: false,
  hasMode: false,
  features: [] as readonly [],
  pluginItemsWidth: 0,
};

function CompactAgentControlsToolbar({
  serverId,
  agentId,
  targetKey,
  triggerData,
  onDropdownClose,
  onModelSelectorOpen,
  onRetryModelProvider,
}: {
  serverId: string;
  agentId: string;
  targetKey: string;
  triggerData: AgentControlTriggerData;
  onDropdownClose?: () => void;
  onModelSelectorOpen: () => void;
  onRetryModelProvider: (provider: AgentProvider) => void;
}) {
  const { t } = useTranslation();
  const isCompactFormFactor = useIsCompactFormFactor();
  const toolbarSizing = controlSizingForLayout(isCompactFormFactor);
  const toolbarGeometry = useMemo(() => composerToolbarGeometry(toolbarSizing), [toolbarSizing]);
  const { fontScale } = useWindowDimensions();
  const [density, setDensity] = useState<ComposerControlDensity>("compact");
  const densityRef = useRef<ComposerControlDensity>("compact");
  const availableWidthRef = useRef(0);

  const disabled = !triggerData.client;
  // The toolbar only shows which profile is active. Switching profiles lives in the sheet, whose
  // picker mounts after the workspace reveal.
  const activeProfile = useControlsActiveProfile({
    serverId,
    agent: triggerData.agent,
    activeStagedSwitch: triggerData.activeStagedSwitch,
  });
  const profileLabel = resolveActiveProfileName(activeProfile);
  const effortKeys = useShortcutKeys(
    triggerData.thinkingOptions.length > 1 && !disabled ? "paseo/message-input.effort-cycle" : null,
  );
  const presentation = useMemo(() => resolveComposerControlPresentation(density), [density]);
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
        controls: { ...COMPACT_DENSITY_CONTROLS_BASE, profileLabel, fontScale },
        geometry: toolbarGeometry,
        minimumDensity: "compact",
      });
      if (nextDensity === densityRef.current) return;
      densityRef.current = nextDensity;
      setDensity(nextDensity);
    },
    [fontScale, profileLabel, toolbarGeometry],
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
  useEffect(() => {
    if (availableWidthRef.current > 0) {
      updateDensityForWidth(availableWidthRef.current);
    }
  }, [updateDensityForWidth]);

  const selectedModelLabel = useMemo(
    () =>
      resolveSingleProviderSelectedModelLabel({
        entry: triggerData.snapshotSelectedEntry,
        selectedProvider: triggerData.effectiveProvider,
        selectedModel: triggerData.modelSelection.activeModelId ?? "",
        isLoading: triggerData.isModelLoading,
      }),
    [
      triggerData.effectiveProvider,
      triggerData.isModelLoading,
      triggerData.modelSelection.activeModelId,
      triggerData.snapshotSelectedEntry,
    ],
  );
  const thinkingLabel =
    triggerData.thinkingOptions.length > 0
      ? findOptionLabel(
          triggerData.thinkingOptions,
          triggerData.modelSelection.selectedThinkingId ?? undefined,
          triggerData.thinkingOptions[0]?.label ?? t("agentControls.thinking.unknown"),
        )
      : null;

  const renderDeferredSheet = useCallback(
    (sheet: CompactModelSheetRenderState) => (
      <CompactAgentControlsDeferredToolbarHost
        serverId={serverId}
        agentId={agentId}
        targetKey={targetKey}
        triggerData={triggerData}
        sheet={sheet}
        presentation={presentation}
        selectedModelLabel={selectedModelLabel}
        onRetryModelProvider={onRetryModelProvider}
      />
    ),
    [
      agentId,
      onRetryModelProvider,
      presentation,
      selectedModelLabel,
      serverId,
      targetKey,
      triggerData,
    ],
  );

  return (
    <ComposerControlLayoutProvider value={layoutContextValue}>
      <View
        style={styles.container}
        onLayout={handleLayout}
        testID="agent-controls-toolbar"
        dataSet={agentControlsToolbarDataSet}
      >
        <AgentProfileControl
          key={targetKey}
          activeProfile={activeProfile}
          agentProfiles={null}
          provider={triggerData.effectiveProvider}
          serverId={serverId}
          disabled={disabled}
        />
        <CompactModelSheetShell
          targetKey={targetKey}
          selectedProvider={triggerData.effectiveProvider}
          triggerLabel={selectedModelLabel}
          selectedModelLabel={selectedModelLabel}
          thinkingLabel={thinkingLabel}
          effortKeys={effortKeys}
          onOpen={onModelSelectorOpen}
          onClose={onDropdownClose}
          disabled={disabled}
          serverId={serverId}
          glyphs={layoutContextValue.glyphs}
          showLabels={presentation.showModelLabel}
          renderSheet={renderDeferredSheet}
        />
      </View>
    </ComposerControlLayoutProvider>
  );
}

function DesktopAgentControls({
  serverId,
  agentId,
  targetKey,
  triggerData,
  onDropdownClose,
  onModelSelectorOpen,
  onRetryModelProvider,
  isCompactLayout,
}: {
  serverId: string;
  agentId: string;
  targetKey: string;
  triggerData: AgentControlTriggerData;
  onDropdownClose?: () => void;
  onModelSelectorOpen: () => void;
  onRetryModelProvider: (provider: AgentProvider) => void;
  isCompactLayout?: boolean;
}) {
  const full = useAgentControlFullModel({ serverId, agentId, triggerData });
  const profileEditor = useAgentProfileEditor(serverId, targetKey);
  const profileActions = resolveAgentProfileEditorActions(
    full.agentProfiles !== null,
    profileEditor,
  );
  const resolvedControlProps = resolveControlledAgentControlsProps({
    effectiveProvider: triggerData.effectiveProvider,
    liveProvider: triggerData.agent.provider,
    selectedModelId: triggerData.modelSelection.activeModelId,
    selectedThinkingId: triggerData.modelSelection.selectedThinkingId,
    thinkingOptions: triggerData.thinkingOptions,
    supportsProviderSwitching: triggerData.supportsProviderSwitching,
    handleSelectProviderAndModel: full.handleSelectProviderAndModel,
    snapshotIsLoading: triggerData.snapshotIsLoading,
    selectedProviderIsLoading: triggerData.snapshotSelectedEntry?.status === "loading",
  });

  return (
    <>
      <AfterWorkspaceSwitch key={targetKey}>
        <AgentControlCommandCenterRegistration
          sourceId={`agent:${serverId}:${agentId}`}
          enabled={Boolean(triggerData.client)}
          controls={full.commandCenterControls}
        />
      </AfterWorkspaceSwitch>
      {profileEditor.element}
      <ControlledAgentControls
        targetKey={targetKey}
        {...resolvedControlProps}
        modelSelectorProviders={full.agentModelSelectorProviders}
        modelOptions={full.modelOptions}
        onSelectModel={full.handleSelectModel}
        activeProfile={full.activeProfile}
        agentProfiles={full.agentProfiles}
        onApplyAgentProfile={full.agentProfiles?.applyProfile}
        onEditAgentProfiles={full.handleEditAgentProfiles}
        onCreateAgentProfile={profileActions.create}
        onEditAgentProfile={profileActions.edit}
        onSelectThinkingOption={full.handleSelectThinkingOption}
        optionControls={full.agentOptionControls}
        onModelSelectorOpen={onModelSelectorOpen}
        onRetryModelProvider={onRetryModelProvider}
        isRetryingModelProvider={triggerData.snapshotIsRefreshing}
        onDropdownClose={onDropdownClose}
        disabled={!triggerData.client}
        modeControl={full.modeControl}
        modelSelectorServerId={serverId}
        isCompactLayout={isCompactLayout}
      />
    </>
  );
}

export const AgentControls = memo(function AgentControls({
  showToolbar,
  agentId,
  serverId,
  onDropdownClose,
  isCompactLayout,
}: AgentControlsProps) {
  const isCompactFormFactor = useIsCompactFormFactor();
  const { width: viewportWidth } = useViewportSnapshot();
  const isCompact = resolveControlsCompactMode({
    viewportWidth,
    isCompactLayout,
    isCompactFormFactor,
  });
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

  const {
    entries: snapshotEntries,
    isLoading: snapshotIsLoading,
    isRefreshing: snapshotIsRefreshing,
    refresh: refreshSnapshot,
    refetchIfStale: refetchSnapshotIfStale,
  } = useProvidersSnapshot(serverId, { cwd: agent?.cwd });

  const effectiveProvider = activeStagedSwitch?.provider ?? agent?.provider ?? "";
  const snapshotSelectedEntry = useMemo(
    () => resolveProviderSnapshotEntry(snapshotEntries, effectiveProvider || undefined),
    [snapshotEntries, effectiveProvider],
  );
  const models = filterSelectableModels(snapshotSelectedEntry?.models ?? null);
  const selectedProviderIsLoading = snapshotSelectedEntry?.status === "loading";
  const modelSelection = resolveAgentModelSelectionWithStagedSwitch({
    models,
    agent,
    activeStagedSwitch,
  });
  const thinkingOptions = useMemo<AgentControlOption[]>(
    () =>
      (modelSelection.thinkingOptions ?? []).map((option) => ({
        id: option.id,
        label: formatThinkingOptionLabel(option),
      })),
    [modelSelection.thinkingOptions],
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

  const handleModelSelectorOpen = useCallback(() => {
    refetchSnapshotIfStale(supportsProviderSwitching ? undefined : effectiveProvider || undefined, {
      fixedProvider: !supportsProviderSwitching,
    });
  }, [effectiveProvider, refetchSnapshotIfStale, supportsProviderSwitching]);

  const handleRetryModelProvider = useCallback(
    (provider: AgentProvider) => {
      void refreshSnapshot([provider]);
    },
    [refreshSnapshot],
  );

  const targetKey = buildComposerTargetKey(serverId, agentId);

  const triggerData = useMemo<AgentControlTriggerData | null>(() => {
    if (!agent) return null;
    return {
      agent,
      client,
      supportsProviderSwitching,
      activeStagedSwitch,
      snapshotEntries,
      snapshotIsLoading,
      snapshotIsRefreshing,
      refreshSnapshot,
      refetchSnapshotIfStale,
      effectiveProvider,
      snapshotSelectedEntry,
      models,
      modelSelection,
      thinkingOptions,
      isModelLoading: snapshotIsLoading || selectedProviderIsLoading,
    };
  }, [
    activeStagedSwitch,
    agent,
    client,
    effectiveProvider,
    modelSelection,
    models,
    refetchSnapshotIfStale,
    refreshSnapshot,
    selectedProviderIsLoading,
    snapshotEntries,
    snapshotIsLoading,
    snapshotIsRefreshing,
    snapshotSelectedEntry,
    supportsProviderSwitching,
    thinkingOptions,
  ]);

  if (!triggerData) {
    return null;
  }

  let content: React.ReactNode;
  if (!showToolbar) {
    content = (
      <AfterWorkspaceSwitch key={targetKey}>
        <CompactAgentControlsDeferredHost
          serverId={serverId}
          agentId={agentId}
          targetKey={targetKey}
          triggerData={triggerData}
          toolbar={null}
        />
      </AfterWorkspaceSwitch>
    );
  } else if (isCompact) {
    content = (
      <CompactAgentControlsToolbar
        serverId={serverId}
        agentId={agentId}
        targetKey={targetKey}
        triggerData={triggerData}
        onDropdownClose={onDropdownClose}
        onModelSelectorOpen={handleModelSelectorOpen}
        onRetryModelProvider={handleRetryModelProvider}
      />
    );
  } else {
    content = (
      <DesktopAgentControls
        serverId={serverId}
        agentId={agentId}
        targetKey={targetKey}
        triggerData={triggerData}
        onDropdownClose={onDropdownClose}
        onModelSelectorOpen={handleModelSelectorOpen}
        onRetryModelProvider={handleRetryModelProvider}
        isCompactLayout={isCompactLayout}
      />
    );
  }

  return <ComposerModelProvider value={composer}>{content}</ComposerModelProvider>;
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
  const profileEditor = useAgentProfileEditor(
    modelSelectorServerId,
    buildComposerTargetKey(modelSelectorServerId ?? serverId, draftId),
  );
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
        <AfterWorkspaceSwitch key={draftId}>
          <AgentControlCommandCenterRegistration
            sourceId={`draft:${serverId}:${draftId}`}
            enabled={!disabled}
            controls={commandCenterControls}
          />
        </AfterWorkspaceSwitch>
        {showToolbar ? (
          <>
            {profileEditor.element}
            <ControlledAgentControls
              targetKey={draftId}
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

const agentControlsToolbarDataSet = { agentControlsToolbar: "true" };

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
