import type { ComposerPillProps } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Pill, PILL_ICON_SIZE } from "@/components/ui/pill";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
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
export function ComposerPill({
  icon,
  label,
  title,
  disabled = false,
  onPress,
  onLongPress,
}: ComposerPillProps) {
  const frame = useComposerPillItemFrame();
  const toast = useToast();
  const pillRef = useRef<View | null>(null);
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);
  const longPressedRef = useRef(false);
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

  const handlePress = useCallback(() => {
    if (disabled || pendingRef.current) return;
    if (longPressedRef.current) return;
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

  const handleLongPress = useCallback(() => {
    if (!onLongPress || disabled || pendingRef.current) return;
    longPressedRef.current = true;
    onLongPress();
  }, [disabled, onLongPress]);

  const handlePressIn = useCallback(() => {
    longPressedRef.current = false;
  }, []);

  const accessibilityState = useMemo(
    () => ({ busy: pending, disabled: isDisabled }),
    [isDisabled, pending],
  );

  const glyph = useMemo(
    () =>
      pending ? (
        <ThemedLoadingSpinner size={PILL_ICON_SIZE} uniProps={mutedIconMapping} />
      ) : (
        <View
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <ThemedPluginIconView
            icon={parsedIcon}
            size={PILL_ICON_SIZE}
            uniProps={mutedIconMapping}
          />
        </View>
      ),
    [parsedIcon, pending],
  );

  const trigger = (
    <Pill
      ref={pillRef}
      testID={frame?.testID}
      accessibilityRole="button"
      accessibilityLabel={accessibleLabel}
      accessibilityState={accessibilityState}
      aria-busy={pending}
      disabled={isDisabled}
      onPress={handlePress}
      onPressIn={handlePressIn}
      onLongPress={onLongPress ? handleLongPress : undefined}
      raised={isActive}
      icon={glyph}
      label={label || undefined}
      style={styles.pill}
    />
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
  pill: { maxWidth: 160 },
  tooltipLabel: { fontSize: theme.fontSize.sm, color: theme.colors.foreground },
}));
