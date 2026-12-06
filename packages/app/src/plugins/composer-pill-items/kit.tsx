import type { ComposerPillProps } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { composerPillStyles } from "@/composer/pill-styles";
import { useToast } from "@/contexts/toast-api-context";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { parsePluginIcon, PluginIconView } from "../icons";
import { useComposerPillItemFrame } from "./frame";

const ThemedPluginIconView = withUnistyles(PluginIconView);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * A pill above an agent's composer. Matches Paseo's composer pill chrome, pending-promise state,
 * and error toast handling while anchoring any popover opened by `openPopover` to the pressed pill.
 */
export function ComposerPill({ icon, label, title, disabled = false, onPress }: ComposerPillProps) {
  const frame = useComposerPillItemFrame();
  const toast = useToast();
  const pillRef = useRef<View | null>(null);
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const offerAnchor = frame?.offerAnchor;
  const releaseAnchor = frame?.releaseAnchor;
  useEffect(() => {
    const node = pillRef.current;
    offerAnchor?.(node);
    return () => {
      releaseAnchor?.(node);
    };
  }, [offerAnchor, releaseAnchor]);

  // Parsed at render, not registration, so an invalid icon throws to the item's boundary.
  const parsedIcon = useMemo(() => parsePluginIcon("Composer pill", icon), [icon]);
  const tooltipText = title?.trim() || undefined;
  const accessibleLabel = tooltipText ?? (label.trim() || frame?.title || undefined);
  const isDisabled = disabled || pending;
  const isActive = Boolean(frame?.popoverOpen && frame.isAnchoredTo(pillRef.current));
  const [hovered, setHovered] = useState(false);
  const handleHoverIn = useCallback(() => setHovered(true), []);
  const handleHoverOut = useCallback(() => setHovered(false), []);

  const pillStyle = useMemo(
    () => [
      composerPillStyles.body,
      styles.button,
      ((hovered && !isDisabled) || isActive) && composerPillStyles.bodyActive,
      isDisabled && styles.disabled,
    ],
    [hovered, isActive, isDisabled],
  );

  const handlePress = useCallback(() => {
    if (disabled || pendingRef.current) return;
    frame?.anchorTo(pillRef.current);
    try {
      const result = onPress();
      if (!isPromiseLike(result)) return;
      pendingRef.current = true;
      setPending(true);
      void Promise.resolve(result)
        .catch((error: unknown) => {
          toast.error(toErrorMessage(error));
        })
        .finally(() => {
          pendingRef.current = false;
          if (mountedRef.current) setPending(false);
        });
    } catch (error: unknown) {
      toast.error(toErrorMessage(error));
    }
  }, [disabled, frame, onPress, toast]);

  const accessibilityState = useMemo(
    () => ({ busy: pending, disabled: isDisabled }),
    [isDisabled, pending],
  );

  const trigger = (
    <PressHighlight
      ref={pillRef}
      collapsable={false}
      testID={frame?.testID}
      accessibilityRole="button"
      accessibilityLabel={accessibleLabel}
      accessibilityState={accessibilityState}
      aria-busy={pending}
      disabled={isDisabled}
      onPress={handlePress}
      onHoverIn={handleHoverIn}
      onHoverOut={handleHoverOut}
      style={pillStyle}
      highlightStyle={composerPillStyles.bodyActive}
    >
      {pending ? (
        <View style={styles.icon}>
          <ThemedLoadingSpinner size={14} uniProps={mutedIconMapping} />
        </View>
      ) : (
        <View
          style={styles.icon}
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <ThemedPluginIconView icon={parsedIcon} size={14} uniProps={mutedIconMapping} />
        </View>
      )}
      {label ? (
        <Text numberOfLines={1} style={styles.label}>
          {label}
        </Text>
      ) : null}
    </PressHighlight>
  );

  if (!tooltipText) return trigger;

  return (
    <Tooltip enabledOnMobile={false}>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent>
        <Text style={styles.tooltipLabel}>{tooltipText}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  button: { flexShrink: 1, minWidth: 0, maxWidth: 160 },
  disabled: { opacity: theme.opacity[50] },
  tooltipLabel: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
  label: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 1,
  },
  icon: {
    width: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    overflow: "hidden",
    pointerEvents: "none",
  },
}));
