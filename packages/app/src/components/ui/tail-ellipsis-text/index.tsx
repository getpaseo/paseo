import { createRef, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Text, View, type StyleProp, type TextStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { readLayoutWidth } from "@/hooks/use-measured-width";
import { readCurrentViewportSnapshot } from "@/shell-layout/viewport-context";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";
import { LRUCache } from "@/utils/lru-cache";
import { middleEllipsisCandidates, resolveTailEllipsis, tailEllipsisCandidates } from "./resolve";

const rememberedTailEllipsis = new LRUCache<string, string>(128);
const rememberedScopedBoxWidths = new LRUCache<string, number>(32);

function ellipsisCacheKey(text: string, boxWidth: number): string {
  const fontScaleBucket = Math.round((readCurrentViewportSnapshot().fontScale || 1) * 100);
  return `${fontScaleBucket}:${Math.round(boxWidth)}:${text}`;
}

function lookupRememberedTailEllipsis(
  text: string,
  lastResolved: { text: string; shown: string } | null,
  lastBoxWidth: number | null,
  widthScope: string | undefined,
): string | undefined {
  if (lastResolved?.text === text) return lastResolved.shown;
  const lookupWidth =
    lastBoxWidth ?? (widthScope ? (rememberedScopedBoxWidths.peek(widthScope) ?? null) : null);
  if (lookupWidth !== null && lookupWidth > 0) {
    return rememberedTailEllipsis.peek(ellipsisCacheKey(text, lookupWidth));
  }
  return undefined;
}

function resolveInitialTailEllipsis(
  text: string,
  fitted: { text: string; shown: string },
  lastResolved: { text: string; shown: string } | null,
  lastBoxWidth: number | null,
  widthScope: string | undefined,
): string {
  if (fitted.text === text) return fitted.shown;
  return lookupRememberedTailEllipsis(text, lastResolved, lastBoxWidth, widthScope) ?? text;
}

/**
 * One line of text that shrinks with its row and, when it does not fit, loses whole words at the
 * end ("Ten second…", the default) or in the middle while keeping the trailing words
 * ("Fusion…Claude Haiku 5.5 Medium)"), never on a space. It measures itself before it is painted,
 * so the first frame already shows the text that fits.
 */
export function TailEllipsisText({
  text,
  style,
  widthScope,
  testID,
  truncate = "tail",
}: {
  text: string;
  /** Text styles; the component owns its layout. */
  style: StyleProp<TextStyle>;
  /** Optional layout scope key so a freshly remounted instance can look up its last box width. */
  widthScope?: string;
  testID?: string;
  /** `middle` keeps the end of the text readable, for labels whose trailing words distinguish them. */
  truncate?: "tail" | "middle";
}) {
  const candidates = useMemo(
    () => (truncate === "middle" ? middleEllipsisCandidates(text) : tailEllipsisCandidates(text)),
    [text, truncate],
  );
  const box = useRef<View>(null);
  const fullText = useRef<Text>(null);
  const lastBoxWidthRef = useRef<number | null>(null);
  const lastResolvedRef = useRef<{ text: string; shown: string } | null>(null);
  const candidateTexts = useMemo(() => candidates.map(() => createRef<Text>()), [candidates]);
  const [fitted, setFitted] = useState(() => ({
    text,
    shown: lookupRememberedTailEllipsis(text, null, null, widthScope) ?? text,
  }));
  const showing = resolveInitialTailEllipsis(
    text,
    fitted,
    lastResolvedRef.current,
    lastBoxWidthRef.current,
    widthScope,
  );
  const deferral = useLayoutCommitDeferral();

  const fit = useCallback(
    (fromLayoutEffect = false): (() => void) | undefined => {
      const boxWidth = readLayoutWidth(box.current);
      const fullWidth = readLayoutWidth(fullText.current);
      const candidateWidths = candidateTexts.flatMap((ref) => readLayoutWidth(ref.current) ?? []);
      // Not laid out, as in a hidden panel: its layout event measures it when it is shown.
      if (boxWidth === null || fullWidth === null || candidateWidths.length < candidates.length) {
        return undefined;
      }
      const decision = resolveTailEllipsis({
        candidates,
        measurements: { boxWidth, fullWidth, candidateWidths },
      });
      const shown = decision.kind === "truncated" ? decision.text : text;
      lastBoxWidthRef.current = boxWidth;
      if (widthScope) {
        rememberedScopedBoxWidths.set(widthScope, boxWidth);
      }
      lastResolvedRef.current = { text, shown };
      rememberedTailEllipsis.set(ellipsisCacheKey(text, boxWidth), shown);
      // Only a change to what is shown is a state update. Setting the same state again is not free:
      // React keeps the update queued at the urgency of this measurement, and a later render that is
      // less urgent has to be followed by another one in the same task just to drop it.
      if (shown === showing) return undefined;
      if (fromLayoutEffect) {
        return applyOrDeferLayoutUpdate(deferral, () => setFitted({ text, shown }));
      }
      setFitted({ text, shown });
      return undefined;
    },
    [candidates, candidateTexts, deferral, text, showing, widthScope],
  );
  const handleLayout = useCallback(() => {
    fit(false);
  }, [fit]);
  // Every commit, because a sibling can give the box more room without changing this text.
  useLayoutEffect(() => fit(true));

  return (
    <View ref={box} style={styles.box} onLayout={handleLayout}>
      {/* Sizes the box: as wide as the text, or as the row allows. */}
      <Text
        style={[style, styles.sizer]}
        numberOfLines={1}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
      >
        {text}
      </Text>
      <View style={styles.shown} pointerEvents="none">
        <Text
          style={[style, styles.shownText]}
          numberOfLines={1}
          ellipsizeMode="tail"
          testID={testID}
        >
          {showing}
        </Text>
      </View>
      <View
        style={styles.measurer}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
      >
        <Text
          ref={fullText}
          style={[style, styles.measured]}
          numberOfLines={1}
          onLayout={handleLayout}
        >
          {text}
        </Text>
        {candidates.map((candidate, index) => (
          <Text
            key={candidate}
            ref={candidateTexts[index]}
            style={[style, styles.measured]}
            numberOfLines={1}
          >
            {candidate}
          </Text>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // A row, so the absolute measurer below lays its text out at full width on native too.
  box: {
    minWidth: 0,
    flexShrink: 1,
    flexDirection: "row",
  },
  sizer: {
    minWidth: 0,
    flexShrink: 1,
    opacity: 0,
  },
  shown: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  shownText: {
    minWidth: 0,
    flexShrink: 1,
  },
  measurer: {
    position: "absolute",
    left: 0,
    top: 0,
    flexDirection: "row",
    alignItems: "flex-start",
    opacity: 0,
  },
  measured: {
    flexShrink: 0,
  },
});
