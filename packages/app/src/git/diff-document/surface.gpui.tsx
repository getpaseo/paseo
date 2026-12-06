import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, Text, View, type TextStyle, type ViewStyle } from "react-native";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import { lineNumberGutterWidth } from "@/components/code-insets";
import { buildSplitDiffRows, buildUnifiedDiffLines } from "@/utils/diff-layout";
import { compactHighlightTokens, formatDiffContentText } from "@/utils/diff-rendering";
import { DocumentFileHeader } from "./document-file-header";
import type { DiffPalette, DiffSurfaceProps } from "./types";

// GPUI has no Skia canvas, so this surface lays each diff line out with plain React Native
// views and text. The canvas-only features of the mobile surface (inline review threads,
// drag selection, scroll-to-file) are not part of it.

type Layout = DiffSurfaceProps["displayPreferences"]["layout"];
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

type DiffBodyRow =
  | { kind: "single"; key: string; cell: LineCell }
  | { kind: "split"; key: string; left: LineCell | null; right: LineCell | null };

const MONOSPACE = "monospace";
const CODE_PADDING = 8;

export function DiffSurface(props: DiffSurfaceProps) {
  const { displayPreferences, palette } = props;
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
  return (
    <ScrollView
      style={[styles.fill, { backgroundColor: palette.surface }]}
      contentContainerStyle={contentStyle}
    >
      {props.files.map((file, fileIndex) => (
        <FileSection
          key={file.path}
          file={file}
          fileIndex={fileIndex}
          surface={props}
          code={code}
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
}

function FileSection({ file, fileIndex, surface, code }: FileSectionProps) {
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
          layout={surface.displayPreferences.layout}
          wrapLines={surface.displayPreferences.wrapLines}
          palette={surface.palette}
          code={code}
        />
      )}
    </View>
  );
}

interface FileBodyProps {
  file: ParsedDiffFile;
  layout: Layout;
  wrapLines: boolean;
  palette: DiffPalette;
  code: CodeStyle;
}

const FileBody = memo(function FileBody({ file, layout, wrapLines, palette, code }: FileBodyProps) {
  const { t } = useTranslation();
  const bodyStyle = useMemo<ViewStyle>(
    () => ({ borderTopWidth: StyleSheet.hairlineWidth, borderColor: palette.border }),
    [palette.border],
  );
  const rows = useMemo(
    () => (file.status === "binary" || file.status === "too_large" ? [] : bodyRows(file, layout)),
    [file, layout],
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

  const lines = rows.map((row) =>
    row.kind === "single" ? (
      <LineRow
        key={row.key}
        cell={row.cell}
        palette={palette}
        code={code}
        gutterWidth={gutterWidth}
        wrapLines={wrapLines}
      />
    ) : (
      <SplitRow
        key={row.key}
        left={row.left}
        right={row.right}
        palette={palette}
        code={code}
        gutterWidth={gutterWidth}
        wrapLines={wrapLines}
      />
    ),
  );
  if (wrapLines) return <View style={bodyStyle}>{lines}</View>;
  return (
    <ScrollView horizontal style={bodyStyle} contentContainerStyle={styles.unwrappedContent}>
      <View style={styles.unwrappedRows}>{lines}</View>
    </ScrollView>
  );
});

function bodyRows(file: ParsedDiffFile, layout: Layout): DiffBodyRow[] {
  if (layout === "split") {
    return buildSplitDiffRows(file).map((row, index) =>
      row.kind === "header"
        ? {
            kind: "single",
            key: `header-${row.hunkIndex}-${index}`,
            cell: { type: "header", content: row.content, lineNumber: null },
          }
        : { kind: "split", key: `pair-${index}`, left: row.left, right: row.right },
    );
  }
  return buildUnifiedDiffLines(file).map((entry) => ({
    kind: "single",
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

function SplitRow({
  left,
  right,
  ...rest
}: CellProps & { left: LineCell | null; right: LineCell | null }) {
  return (
    <View testID="diff-split-row" style={styles.splitRow}>
      <View style={[styles.splitColumn, rowStyle(left?.type, rest.palette)]}>
        {left ? <LineCellContent cell={left} {...rest} /> : null}
      </View>
      <View style={[styles.splitColumn, rowStyle(right?.type, rest.palette)]}>
        {right ? <LineCellContent cell={right} {...rest} /> : null}
      </View>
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

function rowStyle(type: LineType | undefined, palette: DiffPalette): ViewStyle {
  if (type === "add") return { backgroundColor: palette.additionBackground };
  if (type === "remove") return { backgroundColor: palette.deletionBackground };
  if (type === undefined) return { backgroundColor: palette.emptyBackground };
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
  splitRow: { flexDirection: "row", alignItems: "stretch" },
  splitColumn: { flex: 1, minWidth: 0 },
  cell: { flexDirection: "row", alignItems: "flex-start" },
  gutter: { textAlign: "right", paddingRight: 4, flexShrink: 0 },
  code: { flex: 1, minWidth: 0 },
  codeInset: { paddingLeft: CODE_PADDING },
});
