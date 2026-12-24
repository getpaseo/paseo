import { useCallback, useMemo } from "react";
import { Text, View, type LayoutChangeEvent, type StyleProp, type TextStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { createWidthMemory, useRememberedWidths } from "@/hooks/use-remembered-widths";
import { middleEllipsisCandidates, resolveTailEllipsis, tailEllipsisCandidates } from "./resolve";

interface TextWidths {
  full?: number;
  candidates: (number | undefined)[];
}

const UNMEASURED: TextWidths = { candidates: [] };

// Each text's widths, and the box it was drawn in.
const measuredTexts = createWidthMemory<TextWidths>();

/**
 * One line of text that shrinks with its row and, when it does not fit, loses whole words at the
 * end ("Ten second…", the default) or in the middle while keeping the trailing words
 * ("Fusion…Claude Haiku 5.5 Medium)"). It measures itself, so text it has not measured before
 * stays invisible until its widths are known.
 */
export function TailEllipsisText({
  text,
  style,
  testID,
  truncate = "tail",
}: {
  text: string;
  /** Text styles; the component owns its layout. */
  style: StyleProp<TextStyle>;
  testID?: string;
  /** `middle` keeps the end of the text readable, for labels whose trailing words distinguish them. */
  truncate?: "tail" | "middle";
}) {
  const memoryKey = `${truncate}
${text}`;
  const candidates = useMemo(
    () => (truncate === "middle" ? middleEllipsisCandidates(text) : tailEllipsisCandidates(text)),
    [text, truncate],
  );
  const {
    box: boxWidth,
    content: widths = UNMEASURED,
    onBoxLayout,
    setContent: setWidths,
  } = useRememberedWidths(measuredTexts, memoryKey);

  const measure = useCallback(
    (slot: "full" | number) => (event: LayoutChangeEvent) => {
      const width = readMeasuredWidth(event);
      if (width === null) return;
      setWidths((previous = UNMEASURED) => {
        const known = slot === "full" ? previous.full : previous.candidates[slot];
        if (known === width) return previous;
        if (slot === "full") return { ...previous, full: width };
        const next = [...previous.candidates];
        next[slot] = width;
        return { ...previous, candidates: next };
      });
    },
    [setWidths],
  );

  const decision = resolveTailEllipsis({
    candidates,
    measurements: { boxWidth, fullWidth: widths.full, candidateWidths: widths.candidates },
  });
  const shownText = decision.kind === "truncated" ? decision.text : text;

  return (
    <View style={styles.box} onLayout={onBoxLayout}>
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
          style={[style, styles.shownText, decision.kind === "measuring" && styles.measuring]}
          numberOfLines={1}
          ellipsizeMode="tail"
          testID={testID}
        >
          {shownText}
        </Text>
      </View>
      {/* Keyed by the text, so new text remounts the measurer and every width is measured again.
          A retained node whose size does not change emits no new layout event. */}
      <View
        key={memoryKey}
        style={styles.measurer}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
      >
        <Text style={[style, styles.measured]} numberOfLines={1} onLayout={measure("full")}>
          {text}
        </Text>
        {candidates.map((candidate, index) => (
          <Text
            key={candidate}
            style={[style, styles.measured]}
            numberOfLines={1}
            onLayout={measure(index)}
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
  measuring: {
    opacity: 0,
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
