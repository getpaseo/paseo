import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  ScrollView,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PointerEvent,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { lineNumberGutterWidth } from "@/components/code-insets";
import { buildUnifiedDiffLines, type UnifiedDiffDisplayLine } from "@/utils/diff-layout";
import { compactHighlightTokens, formatDiffContentText } from "@/utils/diff-rendering";
import { DocumentFileHeader } from "./document-file-header";
import { retainHorizontalOffsetsForPaths, horizontalOffsetForPath } from "./horizontal-offsets";
import { FILE_HEADER_HEIGHT } from "./model";
import type { FileRowWindow } from "./row-window";
import { DiffSourceContextMenu, useCopySourceText } from "./source-context-menu";
import type { DiffPalette, DiffSurfaceProps } from "./types";
import type { MeasurableRow, RowSize } from "./row-window-model";
import { useRowWindow, type StickyHeaderStore } from "./use-row-window";

// GPUI has no Skia canvas, so this surface lays each diff line out with plain React Native
// views and text, mounting only the lines near the viewport. The canvas-only features of the
// mobile surface (inline review threads, drag selection) are not part of it. It always lays lines
// out unified: the split layout is offered only where `isWeb` holds, so callers never pass it on
// GPUI.
//
// Lines are not `selectable`: GPUI opens its own Copy menu over selectable text, which would take
// the right click from the source menu.

type LineType = "add" | "remove" | "context" | "header";

interface CodeStyle {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

/** What one file's body shows. A collapsed file has neither a notice nor lines. */
interface FileBodySource {
  file: ParsedDiffFile;
  isCollapsed: boolean;
  /** Set when a message stands in for the source, which then has no lines. */
  notice: "binary" | "too_large" | null;
  lines: UnifiedDiffDisplayLine[];
  maxLineNumber: number;
  /** The longest code line and hunk header, which set the width of an unwrapped file. */
  widest: UnifiedDiffDisplayLine[];
}

const MONOSPACE = "monospace";
const CODE_PADDING = 8;
const STATUS_PADDING = 12;
// Advance of one monospace column relative to the font size, used to guess where a line wraps.
const COLUMN_ASPECT = 0.6;
const TAB_COLUMNS = 8;

export function DiffSurface(props: DiffSurfaceProps) {
  const { files, collapsedFilePaths, displayPreferences, palette, scrollStateRef } = props;
  const wrapLines = displayPreferences.wrapLines;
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
  const sources = useMemo(() => files.map(fileBodySource), [files]);
  const bodies = useMemo(
    () =>
      sources.map((source) =>
        collapsedFilePaths.has(source.file.path) ? collapsed(source) : source,
      ),
    [sources, collapsedFilePaths],
  );
  const rowsAtWidth = useCallback(
    (viewportWidth: number) =>
      bodies.map((body) => ({
        path: body.file.path,
        rows: measurableRows(body, code, viewportWidth),
      })),
    [bodies, code],
  );
  const {
    rowWindow,
    stickyHeaderStore,
    scrollRef,
    scrollToFile,
    onScroll,
    onLayout,
    onContentSizeChange,
    onRowLayout,
  } = useRowWindow({
    filesAtWidth: rowsAtWidth,
    wraps: wrapLines,
    headerHeight: FILE_HEADER_HEIGHT,
    bodyBorderHeight: StyleSheet.hairlineWidth,
    typography: code,
    scrollStateRef,
  });
  const sourceMenu = useSourceMenu(bodies);
  const consumedFocusRef = useRef<string | null>(null);
  const { mode, onToggleFile } = props;
  useEffect(() => {
    if (mode.kind !== "working" || !mode.focusPath) return;
    const focusPath = mode.focusPath;
    const requestKey = `${mode.focusRequestId ?? "initial"}:${focusPath}`;
    if (consumedFocusRef.current === requestKey) return;
    if (collapsedFilePaths.has(focusPath)) onToggleFile(focusPath);
    if (!scrollToFile(focusPath)) return;
    consumedFocusRef.current = requestKey;
    mode.onFocusConsumed?.(requestKey);
  }, [collapsedFilePaths, mode, onToggleFile, scrollToFile]);

  const horizontalOffsetsRef = useRef({ ...scrollStateRef?.current.horizontalOffsets });
  useLayoutEffect(() => {
    horizontalOffsetsRef.current = retainHorizontalOffsetsForPaths(
      horizontalOffsetsRef.current,
      files.map((file) => file.path),
    );
    if (scrollStateRef) {
      scrollStateRef.current.horizontalOffsets = horizontalOffsetsRef.current;
    }
  }, [files, scrollStateRef]);
  const handleHorizontalScroll = useCallback(
    (path: string, offset: number) => {
      horizontalOffsetsRef.current = { ...horizontalOffsetsRef.current, [path]: offset };
      if (scrollStateRef) {
        scrollStateRef.current.horizontalOffsets = horizontalOffsetsRef.current;
      }
    },
    [scrollStateRef],
  );

  return (
    <View style={styles.root}>
      <DiffSourceContextMenu
        canCopy={sourceMenu.canCopy}
        canCopyLine={sourceMenu.canCopyLine}
        onCopy={sourceMenu.copy}
        onCopyLine={sourceMenu.copyLine}
        onSelectAll={sourceMenu.selectAll}
        onClose={sourceMenu.forgetPressedLine}
      >
        <View style={styles.fill} onPointerDownCapture={sourceMenu.onPressDocument}>
          <ScrollView
            ref={scrollRef}
            testID="git-diff-scroll"
            style={[styles.fill, { backgroundColor: palette.surface }]}
            contentContainerStyle={contentStyle}
            onScroll={onScroll}
            onLayout={onLayout}
            onContentSizeChange={onContentSizeChange}
            scrollEventThrottle={16}
          >
            <Spacer height={rowWindow.leading} />
            {rowWindow.files.map((fileWindow) => {
              const body = bodies[fileWindow.fileIndex];
              if (!body) return null;
              return (
                <FileSection
                  key={body.file.path}
                  body={body}
                  {...fileWindow}
                  surface={props}
                  code={code}
                  allSelected={sourceMenu.allSelected}
                  initialHorizontalOffset={horizontalOffsetForPath(
                    horizontalOffsetsRef.current,
                    body.file.path,
                  )}
                  onHorizontalScroll={handleHorizontalScroll}
                  onPressLine={sourceMenu.onPressLine}
                  onRowLayout={wrapLines ? onRowLayout : undefined}
                />
              );
            })}
            <Spacer height={rowWindow.trailing} />
          </ScrollView>
        </View>
      </DiffSourceContextMenu>
      <StickyFileHeaderOverlay store={stickyHeaderStore} bodies={bodies} surface={props} />
    </View>
  );
}

const StickyFileHeaderOverlay = memo(function StickyFileHeaderOverlay({
  store,
  bodies,
  surface,
}: {
  store: StickyHeaderStore;
  bodies: readonly FileBodySource[];
  surface: DiffSurfaceProps;
}) {
  const sticky = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const body = sticky ? bodies[sticky.fileIndex] : undefined;
  const file = body?.file ?? null;
  const isCollapsed = body?.isCollapsed ?? true;
  const fileIndex = sticky?.fileIndex ?? -1;
  const offsetY = sticky?.offsetY ?? 0;
  const section = useMemo(
    () => (file ? { file, fileIndex, path: file.path, isCollapsed } : null),
    [file, fileIndex, isCollapsed],
  );
  const containerStyle = useMemo<ViewStyle>(
    () => ({ ...styles.stickyOverlay, transform: [{ translateY: offsetY }] }),
    [offsetY],
  );
  if (!section || isCollapsed) return null;
  return (
    <View style={containerStyle}>
      <DocumentFileHeader
        file={section}
        selectedPath={surface.selectedPath}
        mode={surface.mode}
        onToggleFile={surface.onToggleFile}
        onSelectPath={surface.onSelectPath}
        testID="git-diff-sticky-header"
      />
    </View>
  );
});

/**
 * What the source menu acts on: the line it was opened on, or every line after Select All. GPUI
 * reports no text selection to JavaScript, so those are the two things it can copy.
 */
function useSourceMenu(bodies: FileBodySource[]) {
  const writeSourceText = useCopySourceText();
  const [pressedLine, setPressedLine] = useState<string | null>(null);
  // Select All holds for the source it was chosen on, and lapses when the files or what is
  // collapsed change.
  const [selectedSource, setSelectedSource] = useState<FileBodySource[] | null>(null);
  // Forgotten rather than only ignored, so a replaced diff is not kept in memory.
  if (selectedSource !== null && selectedSource !== bodies) setSelectedSource(null);
  const allSelected = selectedSource === bodies;
  const hasSource = bodies.some((body) => body.lines.length > 0);
  const onPressDocument = useCallback((event: PointerEvent) => {
    // Runs before the pressed line reports itself, so a press beside the lines leaves none.
    setPressedLine(null);
    if (event.nativeEvent.button === 0) setSelectedSource(null);
  }, []);
  const copy = useCallback(() => {
    if (allSelected) {
      const lines = bodies.flatMap((body) => body.lines.map((entry) => entry.line.content));
      writeSourceText(lines.join("\n"));
      return;
    }
    if (pressedLine !== null) writeSourceText(pressedLine);
  }, [allSelected, bodies, pressedLine, writeSourceText]);
  const copyLine = useCallback(() => {
    if (pressedLine !== null) writeSourceText(pressedLine);
  }, [pressedLine, writeSourceText]);
  const selectAll = useCallback(() => setSelectedSource(bodies), [bodies]);
  // A menu opened without a press, as by Ctrl+click on macOS, must not act on an earlier line.
  const forgetPressedLine = useCallback(() => setPressedLine(null), []);
  return {
    allSelected,
    canCopy: (allSelected && hasSource) || pressedLine !== null,
    canCopyLine: pressedLine !== null,
    copy,
    copyLine,
    selectAll,
    forgetPressedLine,
    onPressDocument,
    onPressLine: setPressedLine,
  };
}

function fileBodySource(file: ParsedDiffFile): FileBodySource {
  const notice = file.status === "binary" || file.status === "too_large" ? file.status : null;
  const lines = notice ? [] : buildUnifiedDiffLines(file);
  return {
    file,
    isCollapsed: false,
    notice,
    lines,
    maxLineNumber: maxLineNumber(file),
    widest: widestLines(lines),
  };
}

function collapsed(source: FileBodySource): FileBodySource {
  return { ...source, isCollapsed: true, notice: null, lines: [] };
}

function measurableRows(
  body: FileBodySource,
  code: CodeStyle,
  viewportWidth: number,
): MeasurableRow[] {
  if (body.notice) {
    return [{ key: body.file, estimatedHeight: statusHeight(code) }];
  }
  const columnWidth = code.fontSize * COLUMN_ASPECT;
  const wrapColumns =
    viewportWidth > 0
      ? Math.max(
          1,
          Math.floor(
            (viewportWidth -
              lineNumberGutterWidth(body.maxLineNumber, code.fontSize) -
              CODE_PADDING) /
              columnWidth,
          ),
        )
      : 0;
  return body.lines.map((entry) => ({
    key: entry.line,
    estimatedHeight:
      wrapColumns > 0
        ? code.lineHeight * Math.max(1, Math.ceil(columns(entry.line.content) / wrapColumns))
        : code.lineHeight,
  }));
}

function statusHeight(code: CodeStyle): number {
  return code.lineHeight + STATUS_PADDING * 2;
}

function columns(content: string): number {
  let count = 0;
  for (const character of content) count += character === "\t" ? TAB_COLUMNS : 1;
  return count;
}

function widestLines(lines: UnifiedDiffDisplayLine[]): UnifiedDiffDisplayLine[] {
  const code = widestLine(lines.filter((entry) => entry.line.type !== "header"));
  const header = widestLine(lines.filter((entry) => entry.line.type === "header"));
  return [code, header].filter((entry) => entry !== undefined);
}

function widestLine(lines: UnifiedDiffDisplayLine[]): UnifiedDiffDisplayLine | undefined {
  let widest: UnifiedDiffDisplayLine | undefined;
  let widestColumns = -1;
  for (const entry of lines) {
    const count = columns(entry.line.content);
    if (count > widestColumns) {
      widest = entry;
      widestColumns = count;
    }
  }
  return widest;
}

function maxLineNumber(file: ParsedDiffFile): number {
  return file.hunks.reduce(
    (max, hunk) => Math.max(max, hunk.oldStart + hunk.oldCount, hunk.newStart + hunk.newCount),
    0,
  );
}

function Spacer({ height }: { height: number }) {
  const style = useMemo<ViewStyle>(() => ({ height }), [height]);
  return height > 0 ? <View style={style} /> : null;
}

interface RowCallbacks {
  onPressLine: (content: string) => void;
  /** Set when rows wrap, where only the mounted row knows its height. */
  onRowLayout: ((line: object, size: RowSize) => void) | undefined;
}

// The window arrives as separate numbers, so a file whose mounted rows did not move is not rendered.
interface FileSectionProps extends RowCallbacks, FileRowWindow {
  body: FileBodySource;
  surface: DiffSurfaceProps;
  code: CodeStyle;
  allSelected: boolean;
  initialHorizontalOffset: number;
  onHorizontalScroll: (path: string, offset: number) => void;
}

const FileSection = memo(function FileSection({ body, surface, ...rest }: FileSectionProps) {
  const { fileIndex } = rest;
  const { file, isCollapsed } = body;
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
          body={body}
          wrapLines={surface.displayPreferences.wrapLines}
          palette={surface.palette}
          {...rest}
        />
      )}
    </View>
  );
});

interface FileBodyProps extends Omit<FileSectionProps, "surface"> {
  wrapLines: boolean;
  palette: DiffPalette;
}

const FileBody = memo(function FileBody({
  body,
  fileIndex,
  rowStart,
  rowEnd,
  before,
  after,
  wrapLines,
  palette,
  code,
  allSelected,
  initialHorizontalOffset,
  onHorizontalScroll,
  onPressLine,
  onRowLayout,
}: FileBodyProps) {
  const { t } = useTranslation();
  const { file } = body;
  const gutterWidth = lineNumberGutterWidth(body.maxLineNumber, code.fontSize);
  const bodyStyle = useMemo<ViewStyle>(
    () => ({ borderTopWidth: StyleSheet.hairlineWidth, borderColor: palette.border }),
    [palette.border],
  );
  const statusStyle = useMemo<ViewStyle>(
    () => ({ ...bodyStyle, height: statusHeight(code) + StyleSheet.hairlineWidth }),
    [bodyStyle, code],
  );

  if (body.notice) {
    const label =
      body.notice === "binary"
        ? t("workspace.git.diff.binaryFile")
        : t("workspace.git.diff.tooLarge");
    return (
      <View style={[statusStyle, styles.status]} testID="diff-status">
        <ColoredText color={palette.foregroundMuted} fontFamily={code.fontFamily}>
          {label}
        </ColoredText>
      </View>
    );
  }

  const cell = { palette, code, gutterWidth, wrapLines };
  const lines = (
    <>
      <Spacer height={before} />
      {body.lines.slice(rowStart, rowEnd).map((entry) => (
        <LineRow
          key={entry.key}
          entry={entry}
          selected={allSelected}
          onPressLine={onPressLine}
          onRowLayout={onRowLayout}
          {...cell}
        />
      ))}
      <Spacer height={after} />
    </>
  );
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
      {body.widest.map((entry) => (
        <View key={entry.key} style={styles.widthSizer}>
          <LineCellContent entry={entry} {...cell} />
        </View>
      ))}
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

interface CellProps {
  entry: UnifiedDiffDisplayLine;
  palette: DiffPalette;
  code: CodeStyle;
  gutterWidth: number;
  wrapLines: boolean;
}

const LineRow = memo(function LineRow({
  selected,
  onPressLine,
  onRowLayout,
  ...cell
}: CellProps & RowCallbacks & { selected: boolean }) {
  const { entry, palette, code, wrapLines } = cell;
  const { line } = entry;
  const style = useMemo<ViewStyle>(
    // An unwrapped row is exactly one line tall, which is what stands in for it when unmounted.
    () => ({ ...rowStyle(line.type, palette), height: wrapLines ? undefined : code.lineHeight }),
    [code.lineHeight, line.type, palette, wrapLines],
  );
  const selectionStyle = useMemo<ViewStyle>(
    () => ({ ...styles.selection, backgroundColor: palette.selection }),
    [palette.selection],
  );
  // Only a secondary press opens the menu; a line recorded by any other would outlive it.
  const handlePointerDown = useCallback(
    (event: PointerEvent) => {
      if (event.nativeEvent.button === 2) onPressLine(line.content);
    },
    [line.content, onPressLine],
  );
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => onRowLayout?.(line, event.nativeEvent.layout),
    [line, onRowLayout],
  );
  return (
    <View
      testID={`diff-line-${line.type}`}
      style={style}
      onPointerDown={handlePointerDown}
      onLayout={onRowLayout ? handleLayout : undefined}
    >
      {selected ? <View style={selectionStyle} /> : null}
      <LineCellContent {...cell} />
    </View>
  );
});

// Memoized for the width-sizer lines, which have no row of their own to hold them still.
const LineCellContent = memo(function LineCellContent({
  entry,
  palette,
  code,
  gutterWidth,
  wrapLines,
}: CellProps) {
  const { line, lineNumber } = entry;
  const isHeader = line.type === "header";
  const textStyle = useMemo<TextStyle>(
    () => ({
      ...code,
      color: isHeader ? palette.foregroundMuted : palette.foreground,
    }),
    [code, isHeader, palette.foreground, palette.foregroundMuted],
  );
  const tokens = isHeader || !line.tokens ? [] : compactHighlightTokens(line.tokens);
  return (
    <View style={styles.cell}>
      {isHeader ? null : (
        <Text
          numberOfLines={1}
          style={[
            textStyle,
            styles.gutter,
            { width: gutterWidth, color: lineNumberColor(line.type, palette) },
          ]}
        >
          {lineNumber == null ? " " : lineNumber}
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
          : formatDiffContentText(line.content)}
      </Text>
    </View>
  );
});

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
  root: { flex: 1, minHeight: 0, overflow: "hidden" },
  fill: { flex: 1, minHeight: 0 },
  stickyOverlay: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 5 },
  status: { paddingHorizontal: 12, paddingVertical: STATUS_PADDING },
  unwrappedContent: { minWidth: "100%" },
  unwrappedRows: { minWidth: "100%", alignSelf: "flex-start" },
  // Lays out the longest line for its width alone, so the file keeps that width while the line
  // itself is unmounted.
  widthSizer: { height: 0, overflow: "hidden" },
  selection: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, opacity: 0.45 },
  cell: { flexDirection: "row", alignItems: "flex-start" },
  gutter: { textAlign: "right", paddingRight: 4, flexShrink: 0 },
  code: { flex: 1, minWidth: 0 },
  codeInset: { paddingLeft: CODE_PADDING },
});
