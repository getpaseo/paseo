import type {
  ComposerPillMark,
  ComposerPillProps,
  ComposerPillSegment,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { Pill, PILL_ICON_SIZE } from "@/components/ui/pill";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ComposerTrackSegments, type ComposerTrackPillSegment } from "@/composer/tracks";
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

const PILL_MARKS: ReadonlySet<string> = new Set<ComposerPillMark>([
  "running",
  "waiting",
  "needs_input",
  "failed",
  "attention",
  "done",
]);

/**
 * A plugin's segments as the track's own. Validated at render, so a bad mark throws to the item's
 * boundary (and a replacing item falls back to Paseo's pill) instead of drawing nothing.
 */
export function toTrackSegments(
  segments: readonly ComposerPillSegment[],
): ComposerTrackPillSegment[] {
  if (!Array.isArray(segments)) throw new Error("Composer pill segments must be an array");
  return segments.map((segment, index) => {
    const mark = segment?.mark ?? null;
    if (mark !== null && !PILL_MARKS.has(mark)) {
      throw new Error(`Composer pill segment ${index} has an unknown mark: ${String(mark)}`);
    }
    if (typeof segment.text !== "string") {
      throw new Error(`Composer pill segment ${index} has no text`);
    }
    return { bucket: mark, text: segment.text };
  });
}

interface PillContent {
  parsedIcon: ReturnType<typeof parsePluginIcon> | null;
  trackSegments: ComposerTrackPillSegment[] | null;
  /** What a screen reader hears when there's no `title`: the label, else the segments' words. */
  spokenText: string | undefined;
}

/**
 * Icon and label, or Paseo's segments in their place. Parsed at render, not registration, so an
 * invalid icon or mark throws to the item's boundary.
 */
function usePillContent(
  icon: ComposerPillProps["icon"],
  label: string,
  segments: ComposerPillProps["segments"],
): PillContent {
  return useMemo(() => {
    if (!segments) {
      return {
        parsedIcon: parsePluginIcon("Composer pill", icon),
        trackSegments: null,
        spokenText: label.trim() || undefined,
      };
    }
    const trackSegments = toTrackSegments(segments);
    return {
      parsedIcon: null,
      trackSegments,
      spokenText: trackSegments.map((segment) => segment.text).join(", ") || undefined,
    };
  }, [icon, label, segments]);
}

function PillGlyph({
  pending,
  parsedIcon,
}: {
  pending: boolean;
  parsedIcon: PillContent["parsedIcon"];
}) {
  if (pending) return <ThemedLoadingSpinner size={PILL_ICON_SIZE} uniProps={mutedIconMapping} />;
  if (!parsedIcon) return null;
  return (
    <View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <ThemedPluginIconView icon={parsedIcon} size={PILL_ICON_SIZE} uniProps={mutedIconMapping} />
    </View>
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
  segments,
  disabled = false,
  onPress,
}: ComposerPillProps) {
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

  const { parsedIcon, trackSegments, spokenText } = usePillContent(icon, label, segments);
  const tooltipText = title?.trim() || undefined;
  const accessibleLabel = tooltipText ?? spokenText ?? frame?.title;
  const isDisabled = disabled || pending;
  const isActive = Boolean(frame?.popoverOpen && frame.isAnchoredTo(pillRef.current));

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

  const glyph = useMemo(
    () => <PillGlyph pending={pending} parsedIcon={parsedIcon} />,
    [parsedIcon, pending],
  );
  const segmentsTestID = frame?.testID ? `${frame.testID}-segments` : undefined;
  const trailing = useMemo(
    () =>
      trackSegments ? (
        <ComposerTrackSegments segments={trackSegments} testID={segmentsTestID} active={isActive} />
      ) : undefined,
    [isActive, segmentsTestID, trackSegments],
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
      raised={isActive}
      icon={glyph}
      label={trackSegments ? undefined : label || undefined}
      trailing={trailing}
      // Segments are a status line, like Paseo's own track pills, which have no width cap.
      style={trackSegments ? undefined : styles.pill}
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
