import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Text,
  View,
  type FlatList as NativeFlatList,
  type LayoutChangeEvent,
  type ListRenderItem,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import Animated, {
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import type { HighlightToken } from "@getpaseo/highlight";
import { FlatList, ScrollView } from "@/components/ui/scroll-view";
import { usePanelAwareHorizontalScrollGesture } from "@/mobile-panels/gestures";
import { syntaxTokenStyleFor } from "@/styles/syntax-token-styles";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import type { EditorVisualTheme } from "../editor/extensions.web";
import { FilePanelLoading } from "../../loading";
import {
  computeHorizontalIndicatorMetrics,
  computeVisibleLineRange,
  measureSourceCodeWidth,
  SOURCE_GUTTER_WIDTH,
  sourceLineHeight,
} from "./layout";
import type { SourcePresentation } from "./presentation";
import { buildSourceLines } from "./source-lines";

interface FileSourceViewProps {
  content: string;
  filename: string;
  location: WorkspaceFileLocation;
  navigationRevision: number;
  presentation: Exclude<SourcePresentation, "unsupported">;
  wrapLines: boolean;
  theme: EditorVisualTheme;
}

/** Lines past the opening line highlighted before the rest of a large file. */
const FIRST_LINES = 200;

/**
 * A virtualized, read-only source view. Shows Loading until the lines around the opening line are
 * highlighted; the rest highlight in the background. A changed file keeps showing the previous
 * lines until its own are ready.
 */
export function FileSourceView({
  content,
  filename,
  location,
  navigationRevision,
  presentation,
  wrapLines,
  theme,
}: FileSourceViewProps) {
  const listRef = useRef<NativeFlatList<HighlightToken[]>>(null);
  const verticalScrollRef = useRef<NativeScrollView>(null);
  const [lines, setLines] = useState<HighlightToken[][] | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [scrollY, setScrollY] = useState(0);
  const horizontalOffset = useSharedValue(0);
  const indicatorOpacity = useSharedValue(0);
  const horizontalGesture = usePanelAwareHorizontalScrollGesture();
  // Navigating within the file does not rebuild its lines; a new build starts at the latest line.
  const openingLine = useRef(location.lineStart);
  useEffect(() => {
    openingLine.current = location.lineStart;
  });
  useEffect(() => {
    const firstLines = (openingLine.current ?? 1) + FIRST_LINES;
    return buildSourceLines({ content, filename, presentation, firstLines }, setLines);
  }, [content, filename, presentation]);
  useEffect(() => {
    horizontalOffset.value = 0;
    indicatorOpacity.value = 0;
  }, [filename, horizontalOffset, indicatorOpacity, wrapLines]);

  const lineCount = lines?.length ?? 0;
  const lineHeight = sourceLineHeight(theme.codeFontSize);

  useEffect(() => {
    if (!location.lineStart || lineCount === 0) return;
    const targetIndex = Math.min(location.lineStart - 1, lineCount - 1);
    if (wrapLines) {
      listRef.current?.scrollToIndex({
        index: targetIndex,
        animated: false,
        viewPosition: 0.5,
      });
    } else {
      const targetY = Math.max(0, targetIndex * lineHeight - viewport.height * 0.5);
      verticalScrollRef.current?.scrollTo({ y: targetY, animated: false });
      setScrollY(targetY);
    }
  }, [lineCount, lineHeight, location.lineStart, navigationRevision, viewport.height, wrapLines]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setViewport((prev) =>
      prev.width === width && prev.height === height ? prev : { width, height },
    );
  }, []);

  const handleVerticalScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const nextY = event.nativeEvent.contentOffset.y;
      setScrollY((prev) => {
        const prevRange = computeVisibleLineRange({
          scrollY: prev,
          viewportHeight: viewport.height,
          lineHeight,
          lineCount,
        });
        const nextRange = computeVisibleLineRange({
          scrollY: nextY,
          viewportHeight: viewport.height,
          lineHeight,
          lineCount,
        });
        return prevRange.start === nextRange.start && prevRange.end === nextRange.end
          ? prev
          : nextY;
      });
    },
    [lineCount, lineHeight, viewport.height],
  );

  const handleHorizontalScroll = useAnimatedScrollHandler({
    onBeginDrag() {
      indicatorOpacity.value = withTiming(1, { duration: 100 });
    },
    onScroll(event) {
      horizontalOffset.value = event.contentOffset.x;
      if (indicatorOpacity.value < 1) {
        indicatorOpacity.value = withTiming(1, { duration: 100 });
      }
    },
    onEndDrag() {
      indicatorOpacity.value = withDelay(600, withTiming(0, { duration: 300 }));
    },
    onMomentumEnd() {
      indicatorOpacity.value = withDelay(600, withTiming(0, { duration: 300 }));
    },
  });

  const handleScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      listRef.current?.scrollToOffset({
        offset: info.index * info.averageItemLength,
        animated: false,
      });
    },
    [],
  );

  const codeWidth = useMemo(
    () =>
      wrapLines
        ? 0
        : measureSourceCodeWidth({
            content,
            codeFontSize: theme.codeFontSize,
            viewportWidth: viewport.width,
          }),
    [content, theme.codeFontSize, viewport.width, wrapLines],
  );

  const indicatorMetrics = useMemo(
    () =>
      wrapLines
        ? { visible: false, maxScrollX: 0, thumbWidth: 0, maxThumbX: 0 }
        : computeHorizontalIndicatorMetrics({ viewportWidth: viewport.width, codeWidth }),
    [codeWidth, viewport.width, wrapLines],
  );

  const indicatorThumbStyle = useAnimatedStyle(() => {
    const progress =
      indicatorMetrics.maxScrollX > 0
        ? Math.min(1, Math.max(0, horizontalOffset.value / indicatorMetrics.maxScrollX))
        : 0;
    return {
      opacity: indicatorOpacity.value,
      width: indicatorMetrics.thumbWidth,
      transform: [{ translateX: progress * indicatorMetrics.maxThumbX }],
    };
  }, [indicatorMetrics.maxScrollX, indicatorMetrics.maxThumbX, indicatorMetrics.thumbWidth]);

  const visibleRange = useMemo(
    () =>
      computeVisibleLineRange({
        scrollY,
        viewportHeight: viewport.height,
        lineHeight,
        lineCount,
      }),
    [lineCount, lineHeight, scrollY, viewport.height],
  );

  const totalHeight = lineCount * lineHeight;
  const topSpacerHeight = visibleRange.start * lineHeight;
  const bodyRowStyle = useMemo(
    () => [styles.unwrappedBodyRow, inlineUnistylesStyle({ height: totalHeight })],
    [totalHeight],
  );
  const gutterColumnStyle = useMemo(
    () => [styles.gutterColumn, inlineUnistylesStyle({ paddingTop: topSpacerHeight })],
    [topSpacerHeight],
  );
  const codeColumnStyle = useMemo(
    () => [
      styles.codeColumn,
      inlineUnistylesStyle({ minWidth: codeWidth, paddingTop: topSpacerHeight }),
    ],
    [codeWidth, topSpacerHeight],
  );
  const fixedLineRowStyle = useMemo(
    () => [styles.unwrappedLine, inlineUnistylesStyle({ height: lineHeight })],
    [lineHeight],
  );

  if (!lines) return <FilePanelLoading />;

  if (wrapLines) {
    return (
      <View style={styles.container} onLayout={handleLayout}>
        <FlatList
          ref={listRef}
          data={lines}
          keyExtractor={sourceLineKey}
          initialNumToRender={24}
          windowSize={9}
          onScrollToIndexFailed={handleScrollToIndexFailed}
          renderItem={renderWrappedSourceLine}
          style={styles.container}
        />
      </View>
    );
  }

  const visibleLines = lines.slice(visibleRange.start, visibleRange.end);

  return (
    <View style={styles.container} onLayout={handleLayout}>
      <ScrollView
        ref={verticalScrollRef}
        style={styles.container}
        showsVerticalScrollIndicator
        nestedScrollEnabled
        scrollEventThrottle={16}
        onScroll={handleVerticalScroll}
      >
        <View style={bodyRowStyle}>
          {/* Gutter sits outside the horizontal ScrollView so it never wobbles on horizontal swipe,
              while sharing the outer vertical ScrollView for lock-step vertical scrolling. */}
          <View style={gutterColumnStyle}>
            {visibleLines.map((_tokens, offsetIndex) => {
              const lineNumber = visibleRange.start + offsetIndex + 1;
              return (
                <Text key={lineNumber} style={[styles.gutter, fixedLineRowStyle]}>
                  {lineNumber}
                </Text>
              );
            })}
          </View>
          <GestureDetector gesture={horizontalGesture}>
            <Animated.ScrollView
              horizontal
              nestedScrollEnabled
              showsHorizontalScrollIndicator={false}
              bounces={false}
              scrollEventThrottle={16}
              onScroll={handleHorizontalScroll}
              style={styles.codeScroll}
            >
              <View style={codeColumnStyle}>
                {visibleLines.map((tokens, offsetIndex) => {
                  const lineNumber = visibleRange.start + offsetIndex + 1;
                  return (
                    <UnwrappedCodeLine key={lineNumber} tokens={tokens} lineHeight={lineHeight} />
                  );
                })}
              </View>
            </Animated.ScrollView>
          </GestureDetector>
        </View>
      </ScrollView>
      {indicatorMetrics.visible ? (
        <View pointerEvents="none" style={styles.horizontalIndicatorTrack}>
          <Animated.View style={[styles.horizontalIndicatorThumb, indicatorThumbStyle]} />
        </View>
      ) : null}
    </View>
  );
}

interface UnwrappedCodeLineProps {
  tokens: HighlightToken[];
  lineHeight: number;
}

const UnwrappedCodeLine = memo(function UnwrappedCodeLine({
  tokens,
  lineHeight,
}: UnwrappedCodeLineProps) {
  let offset = 0;
  return (
    <View style={[styles.unwrappedLine, inlineUnistylesStyle({ height: lineHeight })]}>
      <Text selectable style={styles.unwrappedText}>
        {tokens.map((token) => {
          const key = offset;
          offset += token.text.length;
          return (
            <Text key={key} style={syntaxTokenStyleFor(token.style)}>
              {token.text}
            </Text>
          );
        })}
      </Text>
    </View>
  );
}, sameUnwrappedCodeLine);

function sameUnwrappedCodeLine(
  previous: UnwrappedCodeLineProps,
  next: UnwrappedCodeLineProps,
): boolean {
  return (
    previous.lineHeight === next.lineHeight &&
    previous.tokens.length === next.tokens.length &&
    previous.tokens.every(
      (token, index) =>
        token.text === next.tokens[index].text && token.style === next.tokens[index].style,
    )
  );
}

interface SourceLineProps {
  tokens: HighlightToken[];
  number: number;
}

// Finishing the highlight replaces every line; the lines already highlighted stay as they were.
const SourceLineView = memo(function SourceLineView({ tokens, number }: SourceLineProps) {
  // A token's offset in its line identifies it; its text and style can repeat.
  let offset = 0;
  return (
    <View style={styles.line}>
      <Text style={styles.gutter}>{number}</Text>
      <Text selectable style={styles.wrappedText}>
        {tokens.map((token) => {
          const key = offset;
          offset += token.text.length;
          return (
            <Text key={key} style={syntaxTokenStyleFor(token.style)}>
              {token.text}
            </Text>
          );
        })}
      </Text>
    </View>
  );
}, sameSourceLine);

function sameSourceLine(previous: SourceLineProps, next: SourceLineProps): boolean {
  return (
    previous.number === next.number &&
    previous.tokens.length === next.tokens.length &&
    previous.tokens.every(
      (token, index) =>
        token.text === next.tokens[index].text && token.style === next.tokens[index].style,
    )
  );
}

function sourceLineKey(_tokens: HighlightToken[], index: number): string {
  return String(index);
}

const renderWrappedSourceLine: ListRenderItem<HighlightToken[]> = ({ item, index }) => (
  <SourceLineView tokens={item} number={index + 1} />
);

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, minHeight: 0 },
  unwrappedBodyRow: { flexDirection: "row" },
  gutterColumn: {
    width: SOURCE_GUTTER_WIDTH,
    backgroundColor: theme.colors.surface0,
  },
  codeScroll: {
    flex: 1,
    minWidth: 0,
  },
  codeColumn: {
    alignSelf: "flex-start",
  },
  horizontalIndicatorTrack: {
    position: "absolute",
    left: SOURCE_GUTTER_WIDTH + 4,
    right: 4,
    bottom: 3,
    height: 3,
  },
  horizontalIndicatorThumb: {
    height: 3,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  line: { flexDirection: "row", minHeight: theme.fontSize.code * 1.45 },
  unwrappedLine: { justifyContent: "center" },
  gutter: {
    width: SOURCE_GUTTER_WIDTH,
    paddingRight: theme.spacing[3],
    textAlign: "right",
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    lineHeight: theme.fontSize.code * 1.45,
  },
  wrappedText: {
    flex: 1,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    lineHeight: theme.fontSize.code * 1.45,
  },
  unwrappedText: {
    flexShrink: 0,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    lineHeight: theme.fontSize.code * 1.45,
  },
}));
