import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Keyboard,
  Text,
  View,
  type LayoutChangeEvent,
  type PressableStateCallbackType,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentProfile, AgentProfilePicker, AgentProfileSeed } from "@/agent-profiles";
import type { ContextBridge } from "@/components/ui/isolated-bottom-sheet-modal";
import { ComboboxTrigger } from "@/components/ui/combobox-trigger";
import { TailEllipsisText } from "@/components/ui/tail-ellipsis-text";
import { useProviderIcon } from "@/components/provider-icons";
import { useSelectedModelLabels } from "@/components/model-browser";
import { ComposerToolbarGlyph } from "@/composer/agent-controls/glyph";
import {
  resolveModelTriggerLabels,
  type ModelTriggerMeasurements,
} from "@/composer/agent-controls/layout";
import type { ProviderSelectorProvider } from "@/provider-selection/provider-selection";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import {
  toolbarContentSlot,
  toolbarSlot,
  type ToolbarGlyphs,
} from "@/components/ui/control-geometry";
import { getAgentControlHintKey, shortModelLabel } from "./utils";
import { LRUCache } from "@/utils/lru-cache";
import { useShortcutKeys } from "@/keyboard";
import { useKeyboardToggle } from "@/hooks/use-keyboard-toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ControlTooltipHint } from "./composer-control";
import { useModelPickerShortcut } from "./control-items";
import { AgentSettingsDrawer } from "./agent-settings-drawer";
import type { AgentSheetControls } from "./sheet-home";

interface CompactModelSheetProps {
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

// What the folded model control last measured for the labels it drew. A control that mounts with
// known labels draws them on its first frame, and layout corrects a width that has since changed.
const measuredModelTriggers = new LRUCache<string, Partial<ModelTriggerMeasurements>>(64);

function recallFullWidth(key: string): { key: string; width: number } | null {
  const width = measuredModelTriggers.get(key)?.fullWidth;
  return width === undefined ? null : { key, width };
}

/**
 * Measures the folded model control and decides which labels it shows; see
 * `resolveModelTriggerLabels`. The full width is keyed by what was measured, so a new label is
 * `measuring` until its own width is known instead of reusing the previous label's.
 */
function useModelTriggerLabels(input: {
  modelLabel: string;
  thinkingLabel: string | null;
  glyphSize: number;
}) {
  const { modelLabel, thinkingLabel, glyphSize } = input;
  const measuredKey = `${glyphSize}\n${modelLabel}\n${thinkingLabel ?? ""}`;
  const [availableWidth, setAvailableWidth] = useState(
    () => measuredModelTriggers.get(measuredKey)?.availableWidth,
  );
  const [fullWidth, setFullWidth] = useState(() => recallFullWidth(measuredKey));
  const knownFullWidth =
    fullWidth?.key === measuredKey
      ? fullWidth.width
      : measuredModelTriggers.get(measuredKey)?.fullWidth;

  const onFrameLayout = useCallback((event: LayoutChangeEvent) => {
    const width = readMeasuredWidth(event);
    if (width !== null) setAvailableWidth(width);
  }, []);
  const onFullLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const width = readMeasuredWidth(event);
      if (width === null) return;
      setFullWidth((current) =>
        current?.key === measuredKey && current.width === width
          ? current
          : { key: measuredKey, width },
      );
    },
    [measuredKey],
  );
  useEffect(() => {
    measuredModelTriggers.set(measuredKey, { availableWidth, fullWidth: knownFullWidth });
  }, [measuredKey, availableWidth, knownFullWidth]);

  const labels = resolveModelTriggerLabels({
    hasThinking: thinkingLabel !== null,
    measurements: { availableWidth, fullWidth: knownFullWidth },
  });
  return { labels, measuredKey, onFrameLayout, onFullLayout };
}

export function CompactModelSheet({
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
  const { t } = useTranslation();
  const toggleActionId = useModelPickerShortcut(disabled).action?.id;
  const [isOpen, setIsOpen] = useState(false);
  const availableProviders = useMemo(() => {
    if (canSwitchProvider) return providers;
    const fixedProvider =
      providers.find((entry) => entry.id === selectedProvider) ?? providers[0] ?? null;
    return fixedProvider ? [fixedProvider] : [];
  }, [canSwitchProvider, providers, selectedProvider]);
  const labels = useSelectedModelLabels({
    providers: availableProviders,
    selectedProvider,
    selectedModel,
    isLoading,
  });
  const ModelIcon = useProviderIcon(selectedProvider, serverId);
  const hasSelectedProvider = selectedProvider.trim().length > 0;

  const open = useCallback(() => {
    Keyboard.dismiss();
    setIsOpen(true);
    onOpen?.();
  }, [onOpen]);

  const close = useCallback(() => {
    setIsOpen(false);
    onClose?.();
  }, [onClose]);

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
        ModelIcon={hasSelectedProvider ? ModelIcon : null}
        modelLabel={shortModelLabel(labels.triggerLabel)}
        thinkingLabel={thinkingLabel}
        glyphs={glyphs}
        iconOnly={!showLabels && hasSelectedProvider}
        isOpen={isOpen}
        disabled={disabled}
        onPress={toggle}
        accessibilityLabel={t("modelSelector.selectedModel", {
          model: labels.selectedModelLabel,
        })}
        effortKeys={effortKeys}
      />

      <AgentSettingsDrawer
        visible={isOpen}
        onClose={close}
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
    </>
  );
}

/**
 * The folded model control in the toolbar: the provider glyph, then the model and thinking
 * labels for as long as they fit.
 */
interface ModelSheetTriggerProps {
  /** The selected provider's glyph, or null before a provider is selected. */
  ModelIcon: ReturnType<typeof useProviderIcon> | null;
  modelLabel: string;
  thinkingLabel: string | null;
  glyphs: ToolbarGlyphs;
  iconOnly: boolean;
  isOpen: boolean;
  disabled: boolean;
  onPress: () => void;
  accessibilityLabel: string;
  effortKeys: ReturnType<typeof useShortcutKeys>;
}

function ModelSheetTrigger({
  ModelIcon,
  modelLabel,
  thinkingLabel,
  glyphs,
  iconOnly,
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
  const triggerLabels = useModelTriggerLabels({
    modelLabel,
    thinkingLabel: iconOnly ? null : thinkingLabel,
    glyphSize: glyph.size,
  });
  const providerIconColor =
    glyph.tone === "foreground" ? styles.providerIconForeground.color : styles.providerIcon.color;
  const triggerStyle = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType) => [
      styles.trigger,
      iconOnly && styles.triggerIconOnly,
      hovered && styles.triggerHovered,
      (pressed || isOpen) && styles.triggerPressed,
      disabled && styles.triggerDisabled,
    ],
    [disabled, iconOnly, isOpen],
  );

  const trigger = (
    <View style={styles.triggerFrame} onLayout={triggerLabels.onFrameLayout}>
      <ComboboxTrigger
        collapsable={false}
        disabled={disabled}
        onPress={onPress}
        style={triggerStyle}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        testID="combined-model-selector"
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
          <View
            style={[
              styles.triggerLabels,
              triggerLabels.labels === "measuring" && styles.triggerLabelsMeasuring,
            ]}
          >
            <TailEllipsisText
              text={modelLabel}
              style={styles.triggerText}
              testID="combined-model-selector-model-label"
            />
            {thinkingLabel && triggerLabels.labels !== "model" ? (
              <Text
                style={styles.triggerThinking}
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
          // Keyed by what it measures: a retained node whose size does not change emits no new
          // layout event, so new labels would never be measured.
          key={triggerLabels.measuredKey}
          style={[styles.trigger, styles.triggerMeasurer]}
          onLayout={triggerLabels.onFullLayout}
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          aria-hidden
        >
          {ModelIcon ? <ComposerToolbarGlyph role={glyphRole}>{null}</ComposerToolbarGlyph> : null}
          <View style={styles.triggerLabels}>
            <Text style={[styles.triggerText, styles.triggerMeasuredText]} numberOfLines={1}>
              {modelLabel}
            </Text>
            <Text style={styles.triggerThinking} numberOfLines={1}>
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
  triggerLabelsMeasuring: {
    opacity: 0,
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
