import { memo, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  ScrollView,
  StyleSheet,
  Text,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { lineNumberGutterWidth } from "@/components/code-insets";
import { buildUnifiedDiffLines } from "@/utils/diff-layout";
import { compactHighlightTokens, formatDiffContentText } from "@/utils/diff-rendering";
import { DocumentFileHeader } from "./document-file-header";
import { horizontalOffsetForPath, retainHorizontalOffsetsForPaths } from "./horizontal-offsets";
import type { DiffPalette, DiffSurfaceProps } from "./types";

// GPUI has no Skia canvas, so this surface lays each diff line out with plain React Native
// views and text. The canvas-only features of the mobile surface (inline review threads,
// drag selection, scroll-to-file) are not part of it. It always lays lines out unified: the
// split layout is offered only where `isWeb` holds, so callers never pass it on GPUI.

type LineType = "add" | "remove" | "context" | "header";

interface CodeStyle {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

interface LineCell {
  type: LineType;
  content: string;
  lineNumber: number | null;
  tokens?: ParsedDiffFile["hunks"][number]["lines"][number]["tokens"];
}

const MONOSPACE = "monospace";
const CODE_PADDING = 8;

export function DiffSurface(props: DiffSurfaceProps) {
  const { displayPreferences, palette, scrollStateRef } = props;
  const scrollRef = useRef<ScrollView>(null);
  const pendingScrollRestoreRef = useRef<number | null>(
    scrollStateRef && scrollStateRef.current.verticalOffset > 0
      ? scrollStateRef.current.verticalOffset
      : null,
  );
  const code = useMemo<CodeStyle>(
    () => ({
      fontFamily: displayPreferences.monoFontFamily.trim() || MONOSPACE,
      fontSize: displayPreferences.codeFontSize,
      lineHeight: Math.round(displayPreferences.codeFontSize * 1.5),
    }),
    [displayPreferences.monoFontFamily, displayPreferences.codeFontSize],
  );
  const contentStyle = useMemo<ViewStyle>(
    () => ({ paddingBottom: props.contentInsetBottom ?? 0 }),
    [props.contentInsetBottom],
  );
  useLayoutEffect(() => {
    if (!scrollStateRef) return;
    scrollStateRef.current.horizontalOffsets = retainHorizontalOffsetsForPaths(
      scrollStateRef.current.horizontalOffsets,
      props.files.map((file) => file.path),
    );
  }, [props.files, scrollStateRef]);
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      if (scrollStateRef) {
        scrollStateRef.current.verticalOffset = event.nativeEvent.contentOffset.y;
      }
    },
    [scrollStateRef],
  );
  const handleHorizontalScroll = useCallback(
    (path: string, offset: number) => {
      if (!scrollStateRef) return;
      scrollStateRef.current.horizontalOffsets = {
        ...scrollStateRef.current.horizontalOffsets,
        [path]: offset,
      };
    },
    [scrollStateRef],
  );
  const handleContentSizeChange = useCallback((_width: number, height: number) => {
    const pendingRestore = pendingScrollRestoreRef.current;
    if (pendingRestore !== null && height > 0) {
      pendingScrollRestoreRef.current = null;
      scrollRef.current?.scrollTo({ y: pendingRestore, animated: false });
    }
  }, []);
  return (
    <ScrollView
      ref={scrollRef}
      testID="git-diff-scroll"
      style={[styles.fill, { backgroundColor: palette.surface }]}
      contentContainerStyle={contentStyle}
      onScroll={handleScroll}
      onContentSizeChange={handleContentSizeChange}
      scrollEventThrottle={16}
    >
      {props.files.map((file, fileIndex) => (
        <FileSection
          key={file.path}
          file={file}
          fileIndex={fileIndex}
          surface={props}
          code={code}
          initialHorizontalOffset={horizontalOffsetForPath(
            scrollStateRef?.current.horizontalOffsets ?? {},
            file.path,
          )}
          onHorizontalScroll={handleHorizontalScroll}
        />
      ))}
    </ScrollView>
  );
}

interface FileSectionProps {
  file: ParsedDiffFile;
  fileIndex: number;
  surface: DiffSurfaceProps;
  code: CodeStyle;
  initialHorizontalOffset: number;
  onHorizontalScroll: (path: string, offset: number) => void;
}

function FileSection({
  file,
  fileIndex,
  surface,
  code,
  initialHorizontalOffset,
  onHorizontalScroll,
}: FileSectionProps) {
  const isCollapsed = surface.collapsedFilePaths.has(file.path);
  const section = useMemo(
    () => ({ file, fileIndex, path: file.path, isCollapsed }),
    [file, fileIndex, isCollapsed],
  );
  return (
    <View>
      <DocumentFileHeader
        file={section}
        selectedPath={surface.selectedPath}
        mode={surface.mode}
        onToggleFile={surface.onToggleFile}
        onSelectPath={surface.onSelectPath}
      />
      {isCollapsed ? null : (
        <FileBody
          file={file}
          fileIndex={fileIndex}
          wrapLines={surface.displayPreferences.wrapLines}
          palette={surface.palette}
          code={code}
          initialHorizontalOffset={initialHorizontalOffset}
          onHorizontalScroll={onHorizontalScroll}
        />
      )}
    </View>
  );
}

interface FileBodyProps {
  file: ParsedDiffFile;
  fileIndex: number;
  wrapLines: boolean;
  palette: DiffPalette;
  code: CodeStyle;
  initialHorizontalOffset: number;
  onHorizontalScroll: (path: string, offset: number) => void;
}

const FileBody = memo(function FileBody({
  file,
  fileIndex,
  wrapLines,
  palette,
  code,
  initialHorizontalOffset,
  onHorizontalScroll,
}: FileBodyProps) {
  const { t } = useTranslation();
  const bodyStyle = useMemo<ViewStyle>(
    () => ({ borderTopWidth: StyleSheet.hairlineWidth, borderColor: palette.border }),
    [palette.border],
  );
  const rows = useMemo(
    () => (file.status === "binary" || file.status === "too_large" ? [] : bodyRows(file)),
    [file],
  );
  const gutterWidth = useMemo(
    () => lineNumberGutterWidth(maxLineNumber(file), code.fontSize),
    [file, code.fontSize],
  );

  if (file.status === "binary" || file.status === "too_large") {
    const label =
      file.status === "binary"
        ? t("workspace.git.diff.binaryFile")
        : t("workspace.git.diff.tooLarge");
    return (
      <View style={[bodyStyle, styles.status]} testID="diff-status">
        <ColoredText color={palette.foregroundMuted} fontFamily={code.fontFamily}>
          {label}
        </ColoredText>
      </View>
    );
  }

  const lines = rows.map((row) => (
    <LineRow
      key={row.key}
      cell={row.cell}
      palette={palette}
      code={code}
      gutterWidth={gutterWidth}
      wrapLines={wrapLines}
    />
  ));
  if (wrapLines) return <View style={bodyStyle}>{lines}</View>;
  return (
    <UnwrappedFileScroll
      fileIndex={fileIndex}
      path={file.path}
      bodyStyle={bodyStyle}
      initialOffset={initialHorizontalOffset}
      onScrollOffset={onHorizontalScroll}
    >
      {lines}
    </UnwrappedFileScroll>
  );
});

function UnwrappedFileScroll({
  fileIndex,
  path,
  bodyStyle,
  initialOffset,
  onScrollOffset,
  children,
}: {
  fileIndex: number;
  path: string;
  bodyStyle: ViewStyle;
  initialOffset: number;
  onScrollOffset: (path: string, offset: number) => void;
  children: React.ReactNode;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const pendingRestoreRef = useRef<number | null>(initialOffset > 0 ? initialOffset : null);
  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      onScrollOffset(path, event.nativeEvent.contentOffset.x);
    },
    [onScrollOffset, path],
  );
  const handleContentSizeChange = useCallback((width: number) => {
    const pending = pendingRestoreRef.current;
    if (pending !== null && width > 0) {
      pendingRestoreRef.current = null;
      scrollRef.current?.scrollTo({ x: pending, animated: false });
    }
  }, []);
  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      testID={`diff-file-${fileIndex}-horizontal-scroll`}
      style={bodyStyle}
      contentContainerStyle={styles.unwrappedContent}
      onScroll={handleScroll}
      onContentSizeChange={handleContentSizeChange}
      scrollEventThrottle={16}
    >
      <View style={styles.unwrappedRows}>{children}</View>
    </ScrollView>
  );
}

function bodyRows(file: ParsedDiffFile): Array<{ key: string; cell: LineCell }> {
  return buildUnifiedDiffLines(file).map((entry) => ({
    key: entry.key,
    cell: {
      type: entry.line.type,
      content: entry.line.content,
      lineNumber: entry.lineNumber,
      tokens: entry.line.tokens,
    },
  }));
}

function maxLineNumber(file: ParsedDiffFile): number {
  return file.hunks.reduce(
    (max, hunk) => Math.max(max, hunk.oldStart + hunk.oldCount, hunk.newStart + hunk.newCount),
    0,
  );
}

interface CellProps {
  palette: DiffPalette;
  code: CodeStyle;
  gutterWidth: number;
  wrapLines: boolean;
}

function LineRow({ cell, ...rest }: CellProps & { cell: LineCell }) {
  return (
    <View testID={`diff-line-${cell.type}`} style={rowStyle(cell.type, rest.palette)}>
      <LineCellContent cell={cell} {...rest} />
    </View>
  );
}

function LineCellContent({
  cell,
  palette,
  code,
  gutterWidth,
  wrapLines,
}: CellProps & { cell: LineCell }) {
  const isHeader = cell.type === "header";
  const textStyle = useMemo<TextStyle>(
    () => ({
      ...code,
      color: isHeader ? palette.foregroundMuted : palette.foreground,
    }),
    [code, isHeader, palette.foreground, palette.foregroundMuted],
  );
  const tokens = isHeader || !cell.tokens ? [] : compactHighlightTokens(cell.tokens);
  return (
    <View style={styles.cell}>
      {isHeader ? null : (
        <Text
          numberOfLines={1}
          style={[
            textStyle,
            styles.gutter,
            { width: gutterWidth, color: lineNumberColor(cell.type, palette) },
          ]}
        >
          {cell.lineNumber == null ? " " : cell.lineNumber}
        </Text>
      )}
      <Text
        numberOfLines={wrapLines ? undefined : 1}
        style={[styles.code, textStyle, isHeader ? undefined : styles.codeInset]}
      >
        {tokens.length > 0
          ? tokens.map((token, index) => (
              <ColoredText
                // Tokens carry no identity beyond their position in the line.
                // eslint-disable-next-line react/no-array-index-key
                key={index}
                color={(token.style && palette.syntax[token.style]) || palette.foreground}
              >
                {token.text}
              </ColoredText>
            ))
          : formatDiffContentText(cell.content)}
      </Text>
    </View>
  );
}

function ColoredText({
  color,
  fontFamily,
  children,
}: {
  color: string;
  fontFamily?: string;
  children: string;
}) {
  const style = useMemo<TextStyle>(() => ({ color, fontFamily }), [color, fontFamily]);
  return <Text style={style}>{children}</Text>;
}

function rowStyle(type: LineType, palette: DiffPalette): ViewStyle {
  if (type === "add") return { backgroundColor: palette.additionBackground };
  if (type === "remove") return { backgroundColor: palette.deletionBackground };
  return {};
}

function lineNumberColor(type: LineType, palette: DiffPalette): string {
  if (type === "add") return palette.addition;
  if (type === "remove") return palette.deletion;
  return palette.foregroundMuted;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  status: { paddingHorizontal: 12, paddingVertical: 12 },
  unwrappedContent: { minWidth: "100%" },
  unwrappedRows: { minWidth: "100%", alignSelf: "flex-start" },
  cell: { flexDirection: "row", alignItems: "flex-start" },
  gutter: { textAlign: "right", paddingRight: 4, flexShrink: 0 },
  code: { flex: 1, minWidth: 0 },
  codeInset: { paddingLeft: CODE_PADDING },
});
