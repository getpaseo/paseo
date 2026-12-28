import type { DiffDocumentModel, DiffFileSection, DiffRow } from "../types";
import { resolveVisibleFileSections } from "../header-layout";
import { chunksInWindow, type DiffChunk } from "./chunks";
import type { ChunkPictures, DiffScene } from "./scene";

/** Draws the pieces of a scene. `Style` is everything their look depends on besides the diff. */
export interface ScenePainter<Picture, Style> {
  recordHeader(file: DiffFileSection, style: Style): Picture;
  recordChunk(chunk: DiffChunk, file: DiffFileSection, style: Style): ChunkPictures<Picture>;
}

export interface RecordedScene<Picture> {
  scene: DiffScene<Picture>;
  /** Pictures the scene no longer uses. Dispose of them once nothing paints the previous scene. */
  retired: Picture[];
}

export interface SceneRecorder<Picture, Style> {
  record(input: {
    model: DiffDocumentModel;
    window: { top: number; bottom: number };
    style: Style;
  }): RecordedScene<Picture>;
  /** Forgets every picture and hands them over to be disposed of. */
  clear(): Picture[];
}

interface RecordedChunk<Picture> {
  chunk: DiffChunk;
  file: DiffFileSection;
  pictures: ChunkPictures<Picture>;
}

interface RecordedHeader<Picture> {
  file: DiffFileSection;
  picture: Picture;
}

interface Recordings<Picture> {
  chunks: Map<string, RecordedChunk<Picture>>;
  headers: Map<string, RecordedHeader<Picture>>;
}

/** Records the part of a diff inside a window, reusing every picture whose content is unchanged. */
export function createSceneRecorder<Picture, Style>(
  painter: ScenePainter<Picture, Style>,
): SceneRecorder<Picture, Style> {
  let recordings = emptyRecordings<Picture>();
  let recordedStyle: Style | null = null;

  return {
    record({ model, window, style }) {
      const previous = recordings;
      const reusable = style === recordedStyle ? previous : emptyRecordings<Picture>();
      const next = emptyRecordings<Picture>();

      const files = resolveVisibleFileSections({
        files: model.files,
        scrollTop: window.top,
        viewportHeight: window.bottom - window.top,
        overscan: 0,
      }).files.map((file) => {
        const knownHeader = reusable.headers.get(file.path);
        const header =
          knownHeader && hasSameHeader(knownHeader.file, file)
            ? knownHeader.picture
            : painter.recordHeader(file, style);
        next.headers.set(file.path, { file, picture: header });

        const chunks = chunksInWindow(model, file, window).map((chunk) => {
          const knownChunk = reusable.chunks.get(chunk.key);
          const pictures =
            knownChunk && hasSameContent(knownChunk, chunk, file)
              ? knownChunk.pictures
              : painter.recordChunk(chunk, file, style);
          next.chunks.set(chunk.key, { chunk, file, pictures });
          return {
            offset: chunk.top - file.bodyTop,
            height: chunk.height,
            fixed: pictures.fixed,
            code: pictures.code,
          };
        });
        return {
          path: file.path,
          top: file.top,
          headerHeight: file.headerHeight,
          bottom: file.bottom,
          header,
          chunks,
        };
      });

      recordings = next;
      recordedStyle = style;
      const kept = new Set(picturesIn(next));
      return {
        scene: { width: model.viewportWidth, wrapLines: model.wrapLines, files },
        retired: picturesIn(previous).filter((picture) => !kept.has(picture)),
      };
    },
    clear() {
      const retired = picturesIn(recordings);
      recordings = emptyRecordings();
      recordedStyle = null;
      return retired;
    },
  };
}

function emptyRecordings<Picture>(): Recordings<Picture> {
  return { chunks: new Map(), headers: new Map() };
}

function picturesIn<Picture>(recordings: Recordings<Picture>): Picture[] {
  const pictures = [...recordings.headers.values()].map((header) => header.picture);
  for (const chunk of recordings.chunks.values()) {
    pictures.push(chunk.pictures.fixed);
    for (const code of chunk.pictures.code) pictures.push(code.picture);
  }
  return pictures;
}

function hasSameHeader(left: DiffFileSection, right: DiffFileSection): boolean {
  return (
    left.file === right.file ||
    (left.file.additions === right.file.additions &&
      left.file.deletions === right.file.deletions &&
      left.file.isNew === right.file.isNew &&
      left.file.isDeleted === right.file.isDeleted)
  );
}

function hasSameContent<Picture>(
  recorded: RecordedChunk<Picture>,
  chunk: DiffChunk,
  file: DiffFileSection,
): boolean {
  return (
    recorded.file.gutterWidth === file.gutterWidth &&
    recorded.file.contentWidth === file.contentWidth &&
    recorded.chunk.height === chunk.height &&
    recorded.chunk.closesFile === chunk.closesFile &&
    recorded.chunk.rows.length === chunk.rows.length &&
    recorded.chunk.rows.every((row, index) =>
      isSameRow(row, recorded.chunk.top, chunk.rows[index]!, chunk.top),
    )
  );
}

/** A line's cells are replaced when its text is measured and kept when the line only moves. */
function isSameRow(left: DiffRow, leftTop: number, right: DiffRow, rightTop: number): boolean {
  if (left.height !== right.height || left.top - leftTop !== right.top - rightTop) return false;
  if (left.kind === "status") return right.kind === "status" && left.label === right.label;
  return (
    right.kind === "line" && left.cells === right.cells && left.reviewHeight === right.reviewHeight
  );
}
