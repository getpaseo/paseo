import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Keyboard, Text, View, type PressableStateCallbackType } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentProfile, AgentProfilePicker, AgentProfileSeed } from "@/agent-profiles";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { TailEllipsisText } from "@/components/ui/tail-ellipsis-text";
import { useProviderIcon } from "@/components/provider-icons";
import { useSelectedModelLabels } from "@/components/model-browser";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";
import { resolveModelTriggerLabels } from "@/composer/agent-controls/layout";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { useKeyedState } from "@/hooks/use-keyed-state";
import {
  TOUCH_TARGET,
  toolbarContentSlot,
  toolbarSlot,
  type ToolbarGlyphs,
} from "@/components/ui/control-geometry";
import { getAgentControlHintKey, shortModelLabel } from "./utils";
import { useCombinedMeasuredWidthSelection, useMeasuredWidth } from "@/hooks/use-measured-width";
import { readCurrentViewportSnapshot } from "@/shell-layout/viewport-context";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";
import { LRUCache } from "@/utils/lru-cache";
import { useShortcutKeys } from "@/keyboard";
import { useKeyboardToggle } from "@/hooks/use-keyboard-toggle";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isIOS } from "@/constants/platform";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ControlTooltipHint } from "./composer-control";
import { useModelPickerShortcut } from "./control-items";
import { AgentSettingsDrawer } from "./agent-settings-drawer";
import type { AgentSheetControls } from "./sheet-home";

export interface CompactModelSheetRenderState {
  visible: boolean;
  isMounted: boolean;
  onClose: () => void;
  onDismiss: () => void;
  toggleActionId: string | undefined;
}

export interface CompactModelSheetShellProps {
  /** The agent or draft being configured. The sheet and its pages belong to it. */
  targetKey: string;
  selectedProvider: string;
  triggerLabel: string;
  selectedModelLabel: string;
  thinkingLabel: string | null;
  effortKeys: ReturnType<typeof useShortcutKeys>;
  onOpen?: () => void;
  onClose?: () => void;
  disabled?: boolean;
  serverId?: string | null;
  glyphs: ToolbarGlyphs;
  /** False when the toolbar is too narrow for labels: the trigger shows the provider glyph only. */
  showLabels: boolean;
  renderSheet: (state: CompactModelSheetRenderState) => ReactNode;
}

export function selectAvailableModelProviders(
  providers: ProviderSelectorProvider[],
  selectedProvider: string,
  canSwitchProvider: boolean,
): ProviderSelectorProvider[] {
  if (canSwitchProvider) return providers;
  const fixedProvider =
    providers.find((entry) => entry.id === selectedProvider) ?? providers[0] ?? null;
  return fixedProvider ? [fixedProvider] : [];
}

/**
 * Shared compact model trigger and keyed sheet lifecycle owner. Keeps visibility, dismissal
 * teardown, keyboard dismissal, and toggle shortcuts in one place while letting callers mount
 * expensive sheet contents lazily.
 */
export function CompactModelSheetShell({
  targetKey,
  selectedProvider,
  triggerLabel,
  selectedModelLabel,
  thinkingLabel,
  effortKeys,
  onOpen,
  onClose,
  disabled = false,
  serverId = null,
  glyphs,
  showLabels,
  renderSheet,
}: CompactModelSheetShellProps) {
  const { t } = useTranslation();
  const toggleActionId = useModelPickerShortcut(disabled).action?.id;
  const [isOpen, setIsOpen] = useKeyedState(targetKey, false);
  const [isSheetMounted, setIsSheetMounted] = useKeyedState(targetKey, false);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const ModelIcon = useProviderIcon(selectedProvider, serverId);
  const hasSelectedProvider = selectedProvider.trim().length > 0;
  const compact = useIsCompactFormFactor();
  const phonePill = isIOS && compact;

  const open = useCallback(() => {
    Keyboard.dismiss();
    setIsSheetMounted(true);
    setIsOpen(true);
    onOpen?.();
  }, [onOpen, setIsOpen, setIsSheetMounted]);

  const close = useCallback(() => {
    setIsOpen(false);
    onClose?.();
  }, [onClose, setIsOpen]);

  const handleDismiss = useCallback(() => {
    setIsSheetMounted((current) => (isOpenRef.current ? current : false));
  }, [setIsSheetMounted]);

  const toggle = useCallback(() => {
    if (isOpen) {
      close();
      return;
    }
    open();
  }, [close, isOpen, open]);

  return (
    <>
      <ModelSheetTrigger
        ModelIcon={hasSelectedProvider && !phonePill ? ModelIcon : null}
        modelLabel={shortModelLabel(triggerLabel)}
        thinkingLabel={thinkingLabel}
        glyphs={glyphs}
        iconOnly={!phonePill && !showLabels && hasSelectedProvider}
        phonePill={phonePill}
        isOpen={isOpen}
        disabled={disabled}
        onPress={toggle}
        accessibilityLabel={t("modelSelector.selectedModel", {
          model: selectedModelLabel,
        })}
        effortKeys={effortKeys}
      />
      {renderSheet({
        visible: isOpen,
        isMounted: isSheetMounted || isOpen,
        onClose: close,
        onDismiss: handleDismiss,
        toggleActionId,
      })}
    </>
  );
}

interface CompactModelSheetProps {
  /** The agent or draft being configured. The sheet and its pages belong to it. */
  targetKey: string;
  providers: ProviderSelectorProvider[];
  selectedProvider: string;
  selectedModel: string;
  thinkingLabel: string | null;
  effortKeys: ReturnType<typeof useShortcutKeys>;
  onSelect: (provider: string, modelId: string) => void;
  isLoading: boolean;
  profiles?: AgentProfilePicker | null;
  onApplyProfile?: (profileId: string) => void;
  onEditProfiles?: () => void;
  onCreateProfile?: (seed: AgentProfileSeed) => Promise<AgentProfile | null> | void;
  onEditProfile?: (profileId: string) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onRetryProvider?: (provider: AgentProvider) => void;
  isRetryingProvider?: boolean;
  disabled?: boolean;
  serverId?: string | null;
  glyphs: ToolbarGlyphs;
  /** False when the toolbar is too narrow for labels: the trigger shows the provider glyph only. */
  showLabels: boolean;
  canSwitchProvider: boolean;
  /** Carries the composer's contexts into the sheets, which draw away from it. */
  contextBridge?: ContextBridge | null;
  controls: AgentSheetControls;
  /** Plugin controls, drawn after the agent's own. */
  pluginItems: ReactNode;
}

export function CompactModelSheet({
  targetKey,
  providers,
  selectedProvider,
  selectedModel,
  thinkingLabel,
  effortKeys,
  onSelect,
  isLoading,
  profiles = null,
  onApplyProfile,
  onEditProfiles,
  onCreateProfile,
  onEditProfile,
  onOpen,
  onClose,
  onRetryProvider,
  isRetryingProvider = false,
  disabled = false,
  serverId = null,
  glyphs,
  showLabels,
  canSwitchProvider,
  contextBridge = null,
  controls,
  pluginItems,
}: CompactModelSheetProps) {
  const availableProviders = useMemo(
    () => selectAvailableModelProviders(providers, selectedProvider, canSwitchProvider),
    [canSwitchProvider, providers, selectedProvider],
  );
  const labels = useSelectedModelLabels({
    providers: availableProviders,
    selectedProvider,
    selectedModel,
    isLoading,
  });

  const renderSheet = useCallback(
    ({
      visible,
      isMounted,
      onClose: handleClose,
      onDismiss,
      toggleActionId,
    }: CompactModelSheetRenderState) =>
      isMounted ? (
        <AgentSettingsDrawer
          key={targetKey}
          visible={visible}
          onClose={handleClose}
          onDismiss={onDismiss}
          toggleActionId={toggleActionId}
          contextBridge={contextBridge}
          providers={availableProviders}
          selectedProvider={selectedProvider}
          selectedModel={selectedModel}
          selectedModelLabel={labels.selectedModelLabel}
          canSwitchProvider={canSwitchProvider}
          serverId={serverId}
          disabled={disabled}
          controls={controls}
          pluginItems={pluginItems}
          profiles={profiles}
          onSelect={onSelect}
          onApplyProfile={onApplyProfile}
          onEditProfiles={onEditProfiles}
          onCreateProfile={onCreateProfile}
          onEditProfile={onEditProfile}
          onRetryProvider={onRetryProvider}
          isRetryingProvider={isRetryingProvider}
        />
      ) : null,
    [
      availableProviders,
      canSwitchProvider,
      contextBridge,
      controls,
      disabled,
      isRetryingProvider,
      labels.selectedModelLabel,
      onApplyProfile,
      onCreateProfile,
      onEditProfile,
      onEditProfiles,
      onRetryProvider,
      onSelect,
      pluginItems,
      profiles,
      selectedModel,
      selectedProvider,
      serverId,
      targetKey,
    ],
  );

  return (
    <CompactModelSheetShell
      targetKey={targetKey}
      selectedProvider={selectedProvider}
      triggerLabel={labels.triggerLabel}
      selectedModelLabel={labels.selectedModelLabel}
      thinkingLabel={thinkingLabel}
      effortKeys={effortKeys}
      onOpen={onOpen}
      onClose={onClose}
      disabled={disabled}
      serverId={serverId}
      glyphs={glyphs}
      showLabels={showLabels}
      renderSheet={renderSheet}
    />
  );
}

/**
 * The folded model control in the toolbar: the provider glyph, then the model and thinking
 * labels for as long as they fit.
 */
export interface ModelSheetTriggerProps {
  /** The selected provider's glyph, or null before a provider is selected. */
  ModelIcon: ReturnType<typeof useProviderIcon> | null;
  modelLabel: string;
  thinkingLabel: string | null;
  glyphs: ToolbarGlyphs;
  iconOnly: boolean;
  phonePill: boolean;
  isOpen: boolean;
  disabled: boolean;
  onPress: () => void;
  accessibilityLabel: string;
  effortKeys: ReturnType<typeof useShortcutKeys>;
}

const rememberedTriggerFullWidths = new LRUCache<string, number>(128);
const rememberedTriggerFrameWidths = new LRUCache<string, number>(32);
const MODEL_TRIGGER_BASE_PADDING = 16;
const MODEL_TRIGGER_LABEL_GAP = 4;
const MODEL_TRIGGER_GLYPH_WIDTH = 7.5;
const MODEL_TRIGGER_TOOLBAR_SIBLINGS_WIDTH = 210;
const MODEL_TRIGGER_MIN_FRAME_WIDTH = 80;

function estimateModelTriggerFrameWidth(viewportWidth: number): number {
  const columnWidth = Math.min(viewportWidth, DEFAULT_CONTENT_MAX_WIDTH);
  return Math.max(
    MODEL_TRIGGER_MIN_FRAME_WIDTH,
    columnWidth - MODEL_TRIGGER_TOOLBAR_SIBLINGS_WIDTH,
  );
}

function estimateModelTriggerFullWidth(input: {
  hasIcon: boolean;
  iconSize: number;
  modelLabel: string;
  thinkingLabel: string;
  fontScale: number;
}): number {
  const iconChrome = input.hasIcon ? input.iconSize + 8 : 0;
  const chars = input.modelLabel.length + input.thinkingLabel.length;
  return (
    MODEL_TRIGGER_BASE_PADDING +
    iconChrome +
    MODEL_TRIGGER_LABEL_GAP +
    chars * MODEL_TRIGGER_GLYPH_WIDTH * input.fontScale
  );
}

function resolveModelTriggerWidthSeeds(input: {
  iconOnly: boolean;
  hasIcon: boolean;
  iconSize: number;
  modelLabel: string;
  thinkingLabel: string | null;
}): {
  frameKey: string;
  initialFrameWidth: number;
  measurerKey: string | undefined;
  initialFullWidth: number | null;
} {
  const viewport = readCurrentViewportSnapshot();
  const fontScale = viewport.fontScale || 1;
  const frameKey = `${Math.round(viewport.width / 16)}:${input.iconOnly ? 1 : 0}`;
  const initialFrameWidth =
    rememberedTriggerFrameWidths.peek(frameKey) ?? estimateModelTriggerFrameWidth(viewport.width);
  if (input.iconOnly || input.thinkingLabel === null) {
    return { frameKey, initialFrameWidth, measurerKey: undefined, initialFullWidth: null };
  }
  const measurerKey = `${Math.round(fontScale * 100)}:${input.hasIcon ? 1 : 0}:${input.iconSize}:${input.modelLabel}\0${input.thinkingLabel}`;
  const initialFullWidth =
    rememberedTriggerFullWidths.peek(measurerKey) ??
    estimateModelTriggerFullWidth({
      hasIcon: input.hasIcon,
      iconSize: input.iconSize,
      modelLabel: input.modelLabel,
      thinkingLabel: input.thinkingLabel,
      fontScale,
    });
  return { frameKey, initialFrameWidth, measurerKey, initialFullWidth };
}

export function ModelSheetTrigger({
  ModelIcon,
  modelLabel,
  thinkingLabel,
  glyphs,
  iconOnly,
  phonePill,
  isOpen,
  disabled,
  onPress,
  accessibilityLabel,
  effortKeys,
}: ModelSheetTriggerProps) {
  const { t } = useTranslation();
  const { action: toggleAction, keys: modelKeys } = useModelPickerShortcut(disabled);
  useKeyboardToggle({
    action: toggleAction,
    disabled,
    open: isOpen,
    searchFocused: false,
    onToggle: onPress,
  });

  const glyphRole = iconOnly ? "icon" : "label";
  const glyph = glyphs[glyphRole];
  const frameRef = useRef<View>(null);
  const measurerRef = useRef<View>(null);
  const { frameKey, initialFrameWidth, measurerKey, initialFullWidth } =
    resolveModelTriggerWidthSeeds({
      iconOnly,
      hasIcon: ModelIcon !== null,
      iconSize: glyph.size,
      modelLabel,
      thinkingLabel,
    });
  const rememberFrameWidth = useCallback(
    (width: number) => {
      rememberedTriggerFrameWidths.set(frameKey, width);
    },
    [frameKey],
  );
  const rememberMeasurerWidth = useCallback(
    (width: number) => {
      if (measurerKey !== undefined) {
        rememberedTriggerFullWidths.set(measurerKey, width);
      }
    },
    [measurerKey],
  );
  const frame = useMeasuredWidth(frameRef, {
    initialWidth: initialFrameWidth,
    onMeasured: rememberFrameWidth,
  });
  const measurer = useMeasuredWidth(measurerRef, {
    contentKey: measurerKey,
    initialWidth: initialFullWidth,
    onMeasured: rememberMeasurerWidth,
  });
  const labels = useCombinedMeasuredWidthSelection(frame, measurer, (availableWidth, fullWidth) =>
    resolveModelTriggerLabels({
      hasThinking: !iconOnly && thinkingLabel !== null,
      availableWidth,
      fullWidth,
    }),
  );
  const labelWidthScope = `${frameKey}:${labels}`;
  const providerIconColor =
    glyph.tone === "foreground" ? styles.providerIconForeground.color : styles.providerIcon.color;
  const triggerStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType) => [
      styles.trigger,
      phonePill && styles.phonePill,
      iconOnly && styles.triggerIconOnly,
      hovered && styles.triggerHovered,
      (pressed || isOpen) && styles.triggerPressed,
      disabled && styles.triggerDisabled,
    ],
    [disabled, iconOnly, isOpen, phonePill],
  );

  const trigger = (
    <View
      ref={frameRef}
      style={[styles.triggerFrame, phonePill && styles.phoneFrame]}
      onLayout={frame.onLayout}
    >
      <ComboboxTrigger
        collapsable={false}
        disabled={disabled}
        onPress={onPress}
        style={triggerStyle}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        testID="combined-model-selector"
        hitSlop={phonePill ? 4 : undefined}
        chevron={null}
      >
        {ModelIcon ? (
          <ComposerToolbarGlyph role={glyphRole}>
            <ModelIcon
              size={glyph.size}
              strokeWidth={glyph.strokeWidth}
              color={providerIconColor}
            />
          </ComposerToolbarGlyph>
        ) : null}
        {!iconOnly ? (
          <View style={styles.triggerLabels}>
            <TailEllipsisText
              text={modelLabel}
              style={phonePill ? styles.phoneModel : styles.triggerText}
              widthScope={labelWidthScope}
              testID="combined-model-selector-model-label"
            />
            {thinkingLabel && labels !== "model" ? (
              <Text
                style={phonePill ? styles.phoneThinking : styles.triggerThinking}
                numberOfLines={1}
                testID="combined-model-selector-thinking-label"
              >
                {thinkingLabel}
              </Text>
            ) : null}
          </View>
        ) : null}
      </ComboboxTrigger>
      {!iconOnly && thinkingLabel ? (
        <View
          ref={measurerRef}
          style={[styles.trigger, phonePill && styles.phonePill, styles.triggerMeasurer]}
          onLayout={measurer.onLayout}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          aria-hidden
        >
          {ModelIcon ? <ComposerToolbarGlyph role={glyphRole}>{null}</ComposerToolbarGlyph> : null}
          <View style={styles.triggerLabels}>
            <Text
              style={[
                phonePill ? styles.phoneModel : styles.triggerText,
                styles.triggerMeasuredText,
              ]}
              numberOfLines={1}
            >
              {modelLabel}
            </Text>
            <Text
              style={phonePill ? styles.phoneThinking : styles.triggerThinking}
              numberOfLines={1}
            >
              {thinkingLabel}
            </Text>
          </View>
        </View>
      ) : null}
    </View>
  );

  return (
    <Tooltip delayDuration={0} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger asChild triggerRefProp="ref">
        {trigger}
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <ControlTooltipHint label={t(getAgentControlHintKey("model"))} shortcutKeys={modelKeys} />
        {effortKeys ? (
          <ControlTooltipHint
            label={t("settings.shortcuts.help.cycleEffort")}
            shortcutKeys={effortKeys}
          />
        ) : null}
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  trigger: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    ...toolbarContentSlot(),
    borderRadius: theme.borderRadius.full,
    backgroundColor: "transparent",
  },
  triggerIconOnly: {
    ...toolbarSlot(),
    flexShrink: 0,
    paddingHorizontal: 0,
    justifyContent: "center",
  },
  phoneFrame: { minHeight: TOUCH_TARGET },
  phonePill: {
    paddingHorizontal: theme.spacing[3],
    backgroundColor: theme.colors.interactionHighlight,
  },
  phoneModel: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  phoneThinking: {
    flexShrink: 0,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  triggerHovered: {
    backgroundColor: theme.colors.surface2,
  },
  triggerPressed: {
    backgroundColor: theme.colors.surface2,
  },
  triggerDisabled: {
    opacity: 0.5,
  },
  triggerText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  triggerLabels: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  /** The space the trigger may take; the trigger itself stays as wide as its content. */
  triggerFrame: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
  },
  /** An invisible copy of the trigger with both labels untruncated. */
  triggerMeasurer: {
    position: "absolute",
    left: 0,
    top: 0,
    flexShrink: 0,
    opacity: 0,
  },
  triggerMeasuredText: {
    flexShrink: 0,
  },
  triggerThinking: {
    flexShrink: 0,
    color: theme.colors.foregroundExtraMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  providerIcon: {
    color: theme.colors.foregroundMuted,
  },
  providerIconForeground: {
    color: theme.colors.foreground,
  },
}));
