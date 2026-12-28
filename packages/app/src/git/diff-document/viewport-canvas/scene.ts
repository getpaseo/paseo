import { pinnedHeaderTop } from "../header-layout";
import { horizontalOffsetForPath, type DiffHorizontalOffsets } from "../horizontal-offsets";

/** `ClipOp.Intersect`. Importing Skia here would load its native module in tests. */
const CLIP_INTERSECT = 1;

/** Code that slides sideways under a column fixed to the viewport. */
export interface SceneCode<Picture> {
  picture: Picture;
  left: number;
  width: number;
}

export interface ChunkPictures<Picture> {
  /** Row backgrounds, line numbers and borders, which never slide sideways. */
  fixed: Picture;
  code: SceneCode<Picture>[];
}

export interface SceneChunk<Picture> extends ChunkPictures<Picture> {
  /** Distance below the top of its file's body. */
  offset: number;
  height: number;
}

export interface SceneFile<Picture> {
  path: string;
  top: number;
  headerHeight: number;
  bottom: number;
  header: Picture;
  chunks: SceneChunk<Picture>[];
}

/** Everything a frame needs, recorded ahead so painting one only places pictures. */
export interface DiffScene<Picture> {
  width: number;
  wrapLines: boolean;
  files: SceneFile<Picture>[];
}

export interface SceneView<Paint> {
  /** Document offset at the top of the canvas. */
  top: number;
  height: number;
  pixelRatio: number;
  horizontalOffsets: Readonly<DiffHorizontalOffsets>;
  /** The file whose header is pressed or hovered. */
  activePath: string | null;
  headerPaint: Paint;
  activeHeaderPaint: Paint;
}

interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The part of a Skia canvas a scene is painted with. */
export interface SceneCanvas<Picture, Paint> {
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  clipRect(rect: Rectangle, operation: number, antiAlias: boolean): void;
  drawRect(rect: Rectangle, paint: Paint): void;
  drawPicture(picture: Picture): void;
}

// Worklets copy the functions they call when defined, so each is below the ones it uses.

/** Keeps text and hairlines as sharp as a natively laid-out view, whatever the offset. */
function toDevicePixel(value: number, pixelRatio: number): number {
  "worklet";
  return Math.round(value * pixelRatio) / pixelRatio;
}

/**
 * Where a document offset lands on the canvas. Each end snaps before subtracting, so things fixed
 * apart in the document stay that far apart on screen at every scroll offset.
 */
function toCanvasY<Paint>(documentY: number, view: SceneView<Paint>): number {
  "worklet";
  return toDevicePixel(documentY, view.pixelRatio) - toDevicePixel(view.top, view.pixelRatio);
}

function paintBody<Picture, Paint>(
  canvas: SceneCanvas<Picture, Paint>,
  scene: DiffScene<Picture>,
  file: SceneFile<Picture>,
  view: SceneView<Paint>,
): void {
  "worklet";
  const bodyY = toCanvasY(file.top + file.headerHeight, view);
  const slide = scene.wrapLines ? 0 : horizontalOffsetForPath(view.horizontalOffsets, file.path);
  for (const chunk of file.chunks) {
    const y = bodyY + chunk.offset;
    if (y + chunk.height <= 0 || y >= view.height) continue;
    canvas.save();
    canvas.translate(0, y);
    canvas.drawPicture(chunk.fixed);
    for (const code of chunk.code) {
      canvas.save();
      canvas.clipRect(
        { x: code.left, y: 0, width: code.width, height: chunk.height },
        CLIP_INTERSECT,
        false,
      );
      canvas.translate(-slide, 0);
      canvas.drawPicture(code.picture);
      canvas.restore();
    }
    canvas.restore();
  }
}

export function paintScene<Picture, Paint>(
  canvas: SceneCanvas<Picture, Paint>,
  scene: DiffScene<Picture>,
  view: SceneView<Paint>,
): void {
  "worklet";
  for (const file of scene.files) {
    if (file.bottom <= view.top || file.top >= view.top + view.height) continue;
    paintBody(canvas, scene, file, view);
    // The header goes last, over the rows that scroll beneath it once it is pinned.
    const headerY = toCanvasY(pinnedHeaderTop(file, view.top), view);
    canvas.drawRect(
      { x: 0, y: headerY, width: scene.width, height: file.headerHeight },
      file.path === view.activePath ? view.activeHeaderPaint : view.headerPaint,
    );
    canvas.save();
    canvas.translate(0, headerY);
    canvas.drawPicture(file.header);
    canvas.restore();
  }
}
