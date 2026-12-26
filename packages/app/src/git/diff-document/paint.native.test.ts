import type { SkCanvas, SkFont, SkPaint } from "@shopify/react-native-skia";
import { describe, expect, it, vi } from "vitest";
import { DIFF_BODY_BORDER_HEIGHT, expandedBodyBorderTop } from "./model";
import { reviewBackgroundPaint, reviewDividerHeight, reviewGapTop } from "./review-paint";
import type { NativeTextLayout } from "./text.native";
import type { DiffDocumentModel, DiffFileSection } from "./types";

interface DrawnRect {
  x: number;
  y: number;
  width: number;
  height: number;
  paint: unknown;
}

vi.mock("@shopify/react-native-skia", () => {
  const createCanvas = (rects: DrawnRect[]) => ({
    drawRect(rect: { x: number; y: number; width: number; height: number }, paint: unknown) {
      rects.push({ ...rect, paint });
    },
    drawText() {},
    save() {},
    restore() {},
    clipRect() {},
  });

  return {
    ClipOp: { Intersect: 1 },
    PaintStyle: { Stroke: 1 },
    StrokeCap: { Round: 1 },
    StrokeJoin: { Round: 1 },
    Skia: {
      XYWHRect: (x: number, y: number, width: number, height: number) => ({ x, y, width, height }),
      Paint: () => ({ setColor() {} }),
      Color: (color: string) => color,
      PictureRecorder: () => {
        const rects: DrawnRect[] = [];
        return {
          beginRecording: () => createCanvas(rects),
          finishRecordingAsPicture: () => ({ rects }),
        };
      },
    },
  };
});

import { paintNativeViewport, recordNativeSlabPictures, type NativePaints } from "./paint.native";

function buildMultiFileModel(fileCount: number): DiffDocumentModel {
  const files: DiffFileSection[] = [];
  let top = 0;
  for (let i = 0; i < fileCount; i += 1) {
    const isCollapsed = i % 5 === 0;
    const headerHeight = 40;
    const bodyHeight = isCollapsed ? 0 : 120 + (i % 4) * 40;
    const bodyTop = top + headerHeight;
    const bottom = bodyTop + bodyHeight;
    files.push({
      file: {
        path: `src/file-${i}.ts`,
        status: "ok",
        isNew: false,
        isDeleted: false,
        additions: 1,
        deletions: 0,
        hunks: [],
      },
      fileIndex: i,
      path: `src/file-${i}.ts`,
      top,
      headerHeight,
      bodyTop,
      bodyHeight,
      bottom,
      gutterWidth: 40,
      contentWidth: 400,
      rowStart: 0,
      rowEnd: 0,
      isCollapsed,
    });
    top = bottom;
  }
  return {
    files,
    rows: [],
    height: top,
    lineHeight: 18,
    layout: "unified",
    wrapLines: false,
    viewportWidth: 600,
    reviewGeometryKey: "k",
  };
}

function createStubPaints(): NativePaints {
  const make = (name: string) => ({ name }) as unknown as SkPaint;
  return {
    surface: make("surface"),
    border: make("border"),
    foreground: make("foreground"),
    foregroundMuted: make("foregroundMuted"),
    addition: make("addition"),
    deletion: make("deletion"),
    additionBackground: make("additionBackground"),
    deletionBackground: make("deletionBackground"),
    headerSurface: make("headerSurface"),
    headerBorder: make("headerBorder"),
    statusSuccess: make("statusSuccess"),
    statusDanger: make("statusDanger"),
    statusWarning: make("statusWarning"),
    emptyBackground: make("emptyBackground"),
    text: {},
  };
}

function createStubTextLayout(): NativeTextLayout {
  return {
    font: { getTextWidth: (text: string) => text.length * 7 } as unknown as SkFont,
    paragraphs: [],
  };
}

function referenceVisibleBorderYs(
  files: readonly DiffFileSection[],
  scrollTop: number,
  viewportHeight: number,
): number[] {
  const ys: number[] = [];
  for (const file of files) {
    const borderTop = expandedBodyBorderTop(file);
    const isVisible =
      borderTop !== null &&
      borderTop < scrollTop + viewportHeight &&
      borderTop + DIFF_BODY_BORDER_HEIGHT > scrollTop;
    if (isVisible) ys.push(borderTop - scrollTop);
  }
  return ys;
}

describe("native diff review painting", () => {
  it("paints review space with the surface paint and continues the gutter divider", () => {
    const surface = { name: "surface" };
    const border = { name: "border" };
    expect(reviewBackgroundPaint(surface)).toBe(surface);
    expect(reviewBackgroundPaint(surface)).not.toBe(border);
    expect(reviewGapTop(0, 58, 40)).toBe(18);
    expect(reviewDividerHeight(58)).toBe(58);
  });
});

describe("native diff multi-file border painting", () => {
  it("paints the exact same visible borders as a full linear scan across 200 files", () => {
    const model = buildMultiFileModel(200);
    const paints = createStubPaints();
    const textLayout = createStubTextLayout();
    const viewportHeight = 500;
    const scrollOffsets = [
      0,
      model.files[1]!.bottom - DIFF_BODY_BORDER_HEIGHT, // exact top boundary
      model.files[1]!.bottom, // just past border
      model.files[75]!.top,
      model.files[150]!.bottom - viewportHeight, // exact bottom boundary
      model.height - viewportHeight,
      model.height + 100, // past end
    ];

    for (const scrollTop of scrollOffsets) {
      const drawn: DrawnRect[] = [];
      const canvas = {
        drawRect(rect: { x: number; y: number; width: number; height: number }, paint: unknown) {
          drawn.push({ ...rect, paint });
        },
        drawText() {},
        save() {},
        restore() {},
        clipRect() {},
      } as unknown as SkCanvas;

      paintNativeViewport({
        canvas,
        model,
        viewportWidth: 600,
        viewportHeight,
        scrollTop,
        horizontalOffsets: {},
        textLayout,
        paints,
      });

      const borderYs = drawn.filter((rect) => rect.paint === paints.border).map((rect) => rect.y);

      expect(borderYs).toEqual(referenceVisibleBorderYs(model.files, scrollTop, viewportHeight));
    }
  });

  it("limits slab border painting to the requested fileIndex when provided", () => {
    const model = buildMultiFileModel(20);
    const paints = createStubPaints();
    const textLayout = createStubTextLayout();
    const targetFile = model.files[3]!;
    const slabTop = targetFile.top - 20;
    const slabHeight = 400;

    const pictures = recordNativeSlabPictures({
      model,
      fileIndex: targetFile.fileIndex,
      top: slabTop,
      height: slabHeight,
      viewportWidth: 600,
      textLayout,
      paints,
    });

    const fixedRects = (pictures.fixed as unknown as { rects: DrawnRect[] }).rects;
    const borderRects = fixedRects.filter((rect) => rect.paint === paints.border);
    expect(borderRects).toEqual([
      {
        x: 0,
        y: expandedBodyBorderTop(targetFile)! - slabTop,
        width: 600,
        height: DIFF_BODY_BORDER_HEIGHT,
        paint: paints.border,
      },
    ]);
  });
});
