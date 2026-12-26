import { createRef, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Text, View, type StyleProp, type TextStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { readLayoutWidth } from "@/hooks/use-measured-width";
import { middleEllipsisCandidates, resolveTailEllipsis, tailEllipsisCandidates } from "./resolve";

/**
 * One line of text that shrinks with its row and, when it does not fit, loses whole words at the
 * end ("Ten second…", the default) or in the middle while keeping the trailing words
 * ("Fusion…Claude Haiku 5.5 Medium)"), never on a space. It measures itself before it is painted,
 * so the first frame already shows the text that fits.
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
  const candidates = useMemo(
    () => (truncate === "middle" ? middleEllipsisCandidates(text) : tailEllipsisCandidates(text)),
    [text, truncate],
  );
  const box = useRef<View>(null);
  const fullText = useRef<Text>(null);
  const candidateTexts = useMemo(() => candidates.map(() => createRef<Text>()), [candidates]);
  const [fitted, setFitted] = useState({ text, shown: text });

  const fit = useCallback(() => {
    const boxWidth = readLayoutWidth(box.current);
    const fullWidth = readLayoutWidth(fullText.current);
    const candidateWidths = candidateTexts.flatMap((ref) => readLayoutWidth(ref.current) ?? []);
    // Not laid out, as in a hidden panel: its layout event measures it when it is shown.
    if (boxWidth === null || fullWidth === null || candidateWidths.length < candidates.length) {
      return;
    }
    const decision = resolveTailEllipsis({
      candidates,
      measurements: { boxWidth, fullWidth, candidateWidths },
    });
    const shown = decision.kind === "truncated" ? decision.text : text;
    setFitted((previous) =>
      previous.text === text && previous.shown === shown ? previous : { text, shown },
    );
  }, [candidates, candidateTexts, text]);
  // Every commit, because a sibling can give the box more room without changing this text.
  useLayoutEffect(fit);

  return (
    <View ref={box} style={styles.box} onLayout={fit}>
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
          {fitted.text === text ? fitted.shown : text}
        </Text>
      </View>
      <View
        style={styles.measurer}
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        aria-hidden
      >
        <Text ref={fullText} style={[style, styles.measured]} numberOfLines={1} onLayout={fit}>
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
