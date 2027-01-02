import {
  ClipOp,
  PaintStyle,
  Skia,
  StrokeCap,
  StrokeJoin,
  type SkCanvas,
  type SkPaint,
  type SkPicture,
} from "@shopify/react-native-skia";
import {
  DIFF_FILE_HEADER_CONTENT_HEIGHT,
  DIFF_FILE_HEADER_HEIGHT,
  DIFF_FILE_HEADER_ICON_SIZE,
  DIFF_FILE_HEADER_LEFT,
  DIFF_FILE_HEADER_RIGHT,
  DIFF_FILE_HEADER_TEXT_GAP,
  allocateDiffHeaderTextWidths,
  diffFileChangeKind,
  diffFileOldPathLabel,
  directorySuffix,
  fileNameForPath,
  formatDiffCount,
} from "@/git/file-header-presentation";
import { DIFF_BODY_BORDER_HEIGHT } from "./model";
import { nativeTextRuns } from "./native-text-runs";
import { codeLineNumberTone } from "./palette";
import { reviewBackgroundPaint, reviewDividerHeight, reviewGapTop } from "./review-paint";
import {
  shapeNativeHeaderText,
  type NativeCodeText,
  type NativeHeaderTextLayout,
  type NativeShapedHeaderText,
} from "./text.native";
import type {
  DiffCell,
  DiffFileSection,
  DiffFragment,
  DiffLineRow,
  DiffPalette,
  DiffRow,
} from "./types";
import type { DiffChunk } from "./viewport-canvas/chunks";
import type { ChunkPictures } from "./viewport-canvas/scene";

const CODE_LEFT_PADDING = 8;

export interface NativePaints {
  surface: SkPaint;
  border: SkPaint;
  foreground: SkPaint;
  foregroundMuted: SkPaint;
  addition: SkPaint;
  deletion: SkPaint;
  additionBackground: SkPaint;
  deletionBackground: SkPaint;
  headerSurface: SkPaint;
  headerActiveSurface: SkPaint;
  headerBorder: SkPaint;
  statusSuccess: SkPaint;
  statusDanger: SkPaint;
  statusWarning: SkPaint;
  emptyBackground: SkPaint;
  text: Record<string, SkPaint>;
}

export function createNativePaints(palette: DiffPalette): NativePaints {
  return {
    surface: solidPaint(palette.surface),
    border: solidPaint(palette.border),
    foreground: solidPaint(palette.foreground),
    foregroundMuted: solidPaint(palette.foregroundMuted),
    addition: solidPaint(palette.addition),
    deletion: solidPaint(palette.deletion),
    additionBackground: solidPaint(palette.additionBackground),
    deletionBackground: solidPaint(palette.deletionBackground),
    headerSurface: solidPaint(palette.headerSurface),
    headerActiveSurface: solidPaint(palette.headerActiveSurface),
    headerBorder: solidPaint(palette.headerBorder),
    statusSuccess: solidPaint(palette.statusSuccess),
    statusDanger: solidPaint(palette.statusDanger),
    statusWarning: solidPaint(palette.statusWarning),
    emptyBackground: solidPaint(palette.emptyBackground),
    text: Object.fromEntries(
      [
        ...new Set([palette.foreground, palette.foregroundMuted, ...Object.values(palette.syntax)]),
      ].map((color) => [color, solidPaint(color)]),
    ),
  };
}

/** The header's content. Its background is painted with it, as pressing the header changes that. */
export function recordNativeHeader(file: DiffFileSection, style: NativeDiffStyle): SkPicture {
  return recordPicture(style.viewportWidth, DIFF_FILE_HEADER_HEIGHT, (canvas) =>
    paintHeader(canvas, file, style),
  );
}

function paintHeader(canvas: SkCanvas, file: DiffFileSection, style: NativeDiffStyle): void {
  const { viewportWidth, paints, headerText } = style;
  canvas.drawRect(
    Skia.XYWHRect(0, DIFF_FILE_HEADER_HEIGHT - 1, viewportWidth, 1),
    paints.headerBorder,
  );
  const iconX = viewportWidth - DIFF_FILE_HEADER_RIGHT - DIFF_FILE_HEADER_ICON_SIZE;
  const additions = `+${formatDiffCount(file.file.additions)}`;
  const deletions = `-${formatDiffCount(file.file.deletions)}`;
  const additionsText = shapeNativeHeaderText({
    layout: headerText,
    text: additions,
    size: "stat",
    tone: "statusSuccess",
  });
  const deletionsText = shapeNativeHeaderText({
    layout: headerText,
    text: deletions,
    size: "stat",
    tone: "statusDanger",
  });
  const statX = iconX - 8 - additionsText.width - 4 - deletionsText.width;
  paintNativeHeaderText(canvas, additionsText, statX);
  paintNativeHeaderText(canvas, deletionsText, statX + additionsText.width + 4);
  paintNativeChangeIcon(
    canvas,
    file,
    iconX,
    (DIFF_FILE_HEADER_CONTENT_HEIGHT - DIFF_FILE_HEADER_ICON_SIZE) / 2,
    paints,
  );

  const available = Math.max(0, statX - DIFF_FILE_HEADER_LEFT);
  const name = fileNameForPath(file.path);
  const origin = diffFileOldPathLabel(file.file) ?? directorySuffix(file.path).trimStart();
  const fitted = fitNativeHeaderText(headerText, name, origin, available);
  canvas.save();
  canvas.clipRect(
    Skia.XYWHRect(DIFF_FILE_HEADER_LEFT, 0, available, DIFF_FILE_HEADER_CONTENT_HEIGHT),
    ClipOp.Intersect,
    false,
  );
  paintNativeHeaderText(canvas, fitted.name, DIFF_FILE_HEADER_LEFT);
  if (fitted.directory.width > 0) {
    paintNativeHeaderText(
      canvas,
      fitted.directory,
      DIFF_FILE_HEADER_LEFT + fitted.name.width + DIFF_FILE_HEADER_TEXT_GAP,
    );
  }
  canvas.restore();
  additionsText.paragraph.dispose();
  deletionsText.paragraph.dispose();
  fitted.name.paragraph.dispose();
  fitted.directory.paragraph.dispose();
}

function paintNativeHeaderText(canvas: SkCanvas, text: NativeShapedHeaderText, x: number): void {
  text.paragraph.paint(canvas, x, (DIFF_FILE_HEADER_CONTENT_HEIGHT - text.height) / 2);
}

function fitNativeHeaderText(
  layout: NativeHeaderTextLayout,
  name: string,
  directory: string,
  available: number,
): { name: NativeShapedHeaderText; directory: NativeShapedHeaderText } {
  let nameText = shapeNativeHeaderText({ layout, text: name, size: "body", tone: "foreground" });
  let directoryText = shapeNativeHeaderText({
    layout,
    text: directory,
    size: "body",
    tone: "foregroundMuted",
  });
  if (nameText.width + (directory ? 4 + directoryText.width : 0) <= available) {
    return { name: nameText, directory: directoryText };
  }

  const widths = allocateDiffHeaderTextWidths({
    available,
    nameWidth: nameText.width,
    directoryWidth: directoryText.width,
  });
  if (widths.name < nameText.width) {
    nameText.paragraph.dispose();
    nameText = shapeNativeHeaderText({
      layout,
      text: name,
      size: "body",
      tone: "foreground",
      maximumWidth: widths.name,
    });
  }
  directoryText.paragraph.dispose();
  directoryText = shapeNativeHeaderText({
    layout,
    text: widths.directory > 0 ? directory : "",
    size: "body",
    tone: "foregroundMuted",
    maximumWidth: widths.directory,
  });
  return { name: nameText, directory: directoryText };
}

function paintNativeChangeIcon(
  canvas: SkCanvas,
  file: DiffFileSection,
  x: number,
  y: number,
  paints: NativePaints,
): void {
  const change = diffFileChangeKind(file.file);
  let source = paints.statusWarning;
  if (change === "added") source = paints.statusSuccess;
  else if (change === "deleted") source = paints.statusDanger;
  const stroke = source.copy();
  stroke.setStyle(PaintStyle.Stroke);
  stroke.setStrokeWidth(DIFF_FILE_HEADER_ICON_SIZE / 12);
  stroke.setStrokeCap(StrokeCap.Round);
  stroke.setStrokeJoin(StrokeJoin.Round);
  const scale = DIFF_FILE_HEADER_ICON_SIZE / 24;
  canvas.drawRRect(
    Skia.RRectXY(
      Skia.XYWHRect(x + 3 * scale, y + 3 * scale, 18 * scale, 18 * scale),
      2 * scale,
      2 * scale,
    ),
    stroke,
  );
  if (change === "added") {
    canvas.drawLine(x + 8 * scale, y + 12 * scale, x + 16 * scale, y + 12 * scale, stroke);
    canvas.drawLine(x + 12 * scale, y + 8 * scale, x + 12 * scale, y + 16 * scale, stroke);
  } else if (change === "deleted") {
    canvas.drawLine(x + 8 * scale, y + 12 * scale, x + 16 * scale, y + 12 * scale, stroke);
  } else if (change === "renamed") {
    canvas.drawLine(x + 7 * scale, y + 12 * scale, x + 17 * scale, y + 12 * scale, stroke);
    canvas.drawLine(x + 14 * scale, y + 9 * scale, x + 17 * scale, y + 12 * scale, stroke);
    canvas.drawLine(x + 14 * scale, y + 15 * scale, x + 17 * scale, y + 12 * scale, stroke);
  } else {
    canvas.drawCircle(x + 12 * scale, y + 12 * scale, scale, stroke);
  }
  stroke.dispose();
}

function solidPaint(color: string): SkPaint {
  const result = Skia.Paint();
  result.setColor(Skia.Color(color));
  return result;
}

/** Everything the look of a recorded diff depends on besides the diff itself. */
export interface NativeDiffStyle {
  viewportWidth: number;
  lineHeight: number;
  paints: NativePaints;
  codeText: NativeCodeText;
  headerText: NativeHeaderTextLayout;
}

/** `full` holds the rows that span the diff, which is every row of a unified one. */
type CodeColumn = "full" | "left" | "right";

interface ColumnBounds {
  left: number;
  width: number;
}

export function recordNativeChunk(
  chunk: DiffChunk,
  file: DiffFileSection,
  style: NativeDiffStyle,
): ChunkPictures<SkPicture> {
  const columns = [...new Set(chunk.rows.flatMap(columnsOf))];
  return {
    fixed: recordPicture(style.viewportWidth, chunk.height, (canvas) =>
      paintFixed(canvas, chunk, file, style),
    ),
    code: columns.map((column) => {
      const bounds = columnBounds(column, style.viewportWidth);
      const gutter = file.gutterWidth + CODE_LEFT_PADDING;
      return {
        left: bounds.left + gutter,
        width: Math.max(0, bounds.width - gutter),
        picture: recordPicture(
          Math.max(style.viewportWidth, file.contentWidth),
          chunk.height,
          (canvas) => paintCode(canvas, chunk, column, bounds.left + gutter, style),
        ),
      };
    }),
  };
}

export function recordPicture(
  width: number,
  height: number,
  paintContent: (canvas: SkCanvas) => void,
): SkPicture {
  "worklet";
  const recorder = Skia.PictureRecorder();
  paintContent(recorder.beginRecording({ x: 0, y: 0, width, height }));
  const picture = recorder.finishRecordingAsPicture();
  // A recorder reports a megabyte of native memory, which would force collections mid-scroll.
  recorder.dispose();
  return picture;
}

function columnsOf(row: DiffRow): CodeColumn[] {
  if (row.kind === "status") return [];
  return row.cells.length === 1 ? ["full"] : ["left", "right"];
}

function columnBounds(column: CodeColumn, viewportWidth: number): ColumnBounds {
  if (column === "full") return { left: 0, width: viewportWidth };
  const width = viewportWidth / 2;
  return { left: column === "left" ? 0 : width, width };
}

function paintFixed(
  canvas: SkCanvas,
  chunk: DiffChunk,
  file: DiffFileSection,
  style: NativeDiffStyle,
): void {
  const { paints, viewportWidth } = style;
  const bounds = { x: 0, y: 0, width: viewportWidth, height: chunk.height };
  // A row taller than its chunk would otherwise paint over the neighbouring ones.
  canvas.clipRect(bounds, ClipOp.Intersect, false);
  canvas.drawRect(bounds, paints.surface);
  for (const row of chunk.rows) {
    const y = row.top - chunk.top;
    if (row.kind === "status") {
      canvas.drawText(
        row.label,
        12,
        y + style.lineHeight,
        paints.foregroundMuted,
        style.codeText.font,
      );
      continue;
    }
    for (const [index, column] of columnsOf(row).entries()) {
      paintFixedCell({
        canvas,
        row,
        cell: row.cells[index] ?? null,
        y,
        column: columnBounds(column, viewportWidth),
        gutterWidth: file.gutterWidth,
        style,
      });
    }
  }
  if (chunk.closesFile) {
    canvas.drawRect(
      {
        x: 0,
        y: chunk.height - DIFF_BODY_BORDER_HEIGHT,
        width: viewportWidth,
        height: DIFF_BODY_BORDER_HEIGHT,
      },
      paints.border,
    );
  }
}

function paintFixedCell(input: {
  canvas: SkCanvas;
  row: DiffLineRow;
  cell: DiffCell | null;
  y: number;
  column: ColumnBounds;
  gutterWidth: number;
  style: NativeDiffStyle;
}): void {
  const { canvas, row, cell, y, column, gutterWidth, style } = input;
  const { paints } = style;
  canvas.drawRect(
    { x: column.left, y, width: column.width, height: row.height },
    cell ? cellBackground(cell, paints) : paints.emptyBackground,
  );
  canvas.drawRect(
    {
      x: column.left,
      y: reviewGapTop(y, row.height, row.reviewHeight),
      width: column.width,
      height: row.reviewHeight,
    },
    reviewBackgroundPaint(paints.surface),
  );
  if (!cell) return;
  canvas.drawRect(
    { x: column.left + gutterWidth, y, width: 1, height: reviewDividerHeight(row.height) },
    paints.border,
  );
  const { font } = style.codeText;
  const label = String(cell.lineNumber ?? "");
  canvas.drawText(
    label,
    column.left + gutterWidth - 7 - font.getTextWidth(label),
    y + style.lineHeight * 0.78,
    paints[codeLineNumberTone(cell)],
    font,
  );
}

function cellBackground(cell: DiffCell, paints: NativePaints): SkPaint {
  switch (cell.type) {
    case "add":
      return paints.additionBackground;
    case "remove":
      return paints.deletionBackground;
    case "header":
      return paints.headerSurface;
    case "empty":
      return paints.emptyBackground;
    case "context":
      return paints.surface;
  }
}

function paintCode(
  canvas: SkCanvas,
  chunk: DiffChunk,
  column: CodeColumn,
  x: number,
  style: NativeDiffStyle,
): void {
  for (const row of chunk.rows) {
    const index = columnsOf(row).indexOf(column);
    const cell = row.kind === "line" && index >= 0 ? row.cells[index] : null;
    if (!cell) continue;
    const y = row.top - chunk.top;
    for (const fragment of cell.fragments) {
      const top = y + fragment.top;
      // One wrapped line can cross many chunks.
      if (top + style.lineHeight <= 0 || top >= chunk.height) continue;
      paintFragment({ canvas, cell, fragment, x, y, style });
    }
  }
}

function paintFragment(input: {
  canvas: SkCanvas;
  cell: DiffCell;
  fragment: DiffFragment;
  x: number;
  y: number;
  style: NativeDiffStyle;
}): void {
  const { canvas, cell, fragment, x, y, style } = input;
  const { paints, codeText } = style;
  const paragraph = codeText.shape(cell, fragment);
  if (paragraph) {
    paragraph.paint(canvas, x, y + fragment.top);
    paragraph.dispose();
    return;
  }
  const baseline = y + fragment.baseline;
  if (cell.tokens.length === 0 || cell.type === "header") {
    const paint = cell.type === "header" ? paints.foregroundMuted : paints.foreground;
    canvas.drawText(fragment.text, x, baseline, paint, codeText.font);
    return;
  }
  for (const run of nativeTextRuns(cell, fragment)) {
    canvas.drawText(
      run.text,
      x + run.left,
      baseline,
      paints.text[run.color] ?? paints.foreground,
      codeText.font,
    );
  }
}
