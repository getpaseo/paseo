import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View, type LayoutChangeEvent, type StyleProp, type TextStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { readMeasuredWidth } from "@/hooks/use-container-width";
import { LRUCache } from "@/utils/lru-cache";
import { resolveTailEllipsis, tailEllipsisCandidates } from "./resolve";

interface TextWidths {
  full?: number;
  candidates: (number | undefined)[];
}

const UNMEASURED: TextWidths = { candidates: [] };

// Each text's widths and the box it was drawn in, so that mounting the same text again draws it on
// the first frame. Layout corrects a width that has since changed.
const measuredTexts = new LRUCache<string, { box?: number; widths: TextWidths }>(64);

function useMeasuredWidths(text: string) {
  // The box belongs to the mounted node and survives a change of text, because a node whose size
  // stays the same reports no new layout.
  const [box, setBox] = useState(() => measuredTexts.peek(text)?.box);
  const [measured, setMeasured] = useState(() => ({
    text,
    widths: measuredTexts.peek(text)?.widths ?? UNMEASURED,
  }));
  // A text that changes in place starts unmeasured even when it is remembered: the box may still
  // have the size the previous text gave it, and only layout tells.
  const widths = measured.text === text ? measured.widths : UNMEASURED;

  const onBoxLayout = useCallback((event: LayoutChangeEvent) => {
    const width = readMeasuredWidth(event);
    if (width !== null) setBox(width);
  }, []);
  const measure = useCallback(
    (slot: "full" | number) => (event: LayoutChangeEvent) => {
      const width = readMeasuredWidth(event);
      if (width === null) return;
      setMeasured((previous) => {
        const known = previous.text === text ? previous.widths : UNMEASURED;
        if ((slot === "full" ? known.full : known.candidates[slot]) === width) return previous;
        if (slot === "full") return { text, widths: { ...known, full: width } };
        const candidates = [...known.candidates];
        candidates[slot] = width;
        return { text, widths: { ...known, candidates } };
      });
    },
    [text],
  );
  // Writing on commit makes a drawn text the newest. Rendering only peeks, so a render React throws
  // away does not change what gets evicted.
  useEffect(() => {
    measuredTexts.set(text, { box, widths });
  }, [text, box, widths]);

  return { box, widths, onBoxLayout, measure };
}

/**
 * One line of text that shrinks with its row and, when it does not fit, ends on a whole word
 * and an ellipsis ("Ten second…"), never on a space. It measures itself, so text it has not
 * measured before stays invisible until its widths are known.
 */
export function TailEllipsisText({
  text,
  style,
  testID,
}: {
  text: string;
  /** Text styles; the component owns its layout. */
  style: StyleProp<TextStyle>;
  testID?: string;
}) {
  const candidates = useMemo(() => tailEllipsisCandidates(text), [text]);
  const { box: boxWidth, widths, onBoxLayout, measure } = useMeasuredWidths(text);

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
        key={text}
        style={styles.measurer}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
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
