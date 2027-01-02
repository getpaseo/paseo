import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { InlineReviewActions } from "@/review";
import type { ReviewableDiffTarget } from "@/utils/diff-layout";
import type { DiffHorizontalOffsets } from "./horizontal-offsets";

/** A line of a diff, found again whatever the heights of the lines above it. */
export interface ScrollPosition {
  path: string;
  /** -1 for the file's header. */
  rowIndex: number;
  /** How far below the row, or the header, the top of the viewport sits. */
  into: number;
}

export interface DiffScrollState {
  verticalOffset: number;
  /** Set by the surface whose line heights are not known until mounted. */
  verticalPosition?: ScrollPosition;
  horizontalOffsets: DiffHorizontalOffsets;
}

interface DiffDocumentBaseProps {
  files: ParsedDiffFile[];
  /** Scrollable space kept below the last line so a floating control never traps content. */
  contentInsetBottom?: number;
  /** Preserves vertical and per-file horizontal scroll offsets across panel unmount/remount cycles. */
  scrollStateRef?: { current: DiffScrollState };
  displayPreferences: {
    layout: "unified" | "split";
    wrapLines: boolean;
    codeFontSize: number;
    monoFontFamily: string;
  };
}

export interface WorkingDiffWorkspaceFileDragScope {
  serverId: string;
  workspaceId: string;
  resolvePath: (path: string) => string;
}

export interface WorkingDiffMode {
  cwd?: string;
  fileRoot?: string;
  baseRef?: string;
  targetRef?: string;
  diffRefreshKey?: string | number;
  kind: "working";
  reviewActions?: InlineReviewActions;
  onFilePress?: (path: string) => void;
  focusPath?: string;
  focusRequestId?: number;
  onFocusConsumed?: (requestKey: string) => void;
  workspaceFileDragScope?: WorkingDiffWorkspaceFileDragScope;
  onOpenFile?: (path: string) => void;
  onOpenToSide?: (path: string) => void;
  onAddToChat?: (path: string) => void;
  onCopyPath?: (path: string) => void;
  onCopyRelativePath?: (path: string) => void;
  onReveal?: (path: string) => void;
  revealTargetName?: string;
  onDownload?: (path: string) => void;
  onDuplicate?: (path: string) => void;
  onRevert?: (path: string, oldPath?: string) => void;
}

export interface CommitDiffMode {
  kind: "commit";
  cwd?: string;
  serverId?: string;
  baseRef?: string;
  targetRef?: string;
}

export type DiffDocumentProps = DiffDocumentBaseProps &
  (
    | {
        mode: WorkingDiffMode;
        collapseState: {
          paths: readonly string[];
          onChange: (paths: string[]) => void;
        };
      }
    | { mode: CommitDiffMode; collapseState?: never }
  );

export interface DiffTypography {
  family: string;
  size: number;
  lineHeight: number;
}

export interface DiffPalette {
  surface: string;
  headerSurface: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  addition: string;
  deletion: string;
  additionBackground: string;
  deletionBackground: string;
  emptyBackground: string;
  selection: string;
  headerActiveSurface: string;
  headerBorder: string;
  statusSuccess: string;
  statusDanger: string;
  statusWarning: string;
  syntax: Record<string, string>;
}

export interface DiffHeaderTypography {
  family: string;
  size: number;
  statSize: number;
}

export interface DiffTokenRun {
  start: number;
  end: number;
  color: string;
}

export interface DiffFragment {
  start: number;
  end: number;
  text: string;
  width: number;
  top: number;
  baseline: number;
  graphemes: DiffGrapheme[];
}

export interface DiffGrapheme {
  start: number;
  end: number;
  text: string;
  width: number;
}

export interface DiffSourceIdentity {
  hunkIndex: number;
  lineIndex: number;
  side: "old" | "new";
}

export interface DiffCell {
  type: "add" | "remove" | "context" | "header" | "empty";
  content: string;
  lineNumber: number | null;
  tokens: DiffTokenRun[];
  fragments: DiffFragment[];
  /** Monospace columns per visual line until this cell is measured. */
  estimatedWrapColumns?: number;
  reviewTarget: ReviewableDiffTarget | null;
  sourceIdentity: DiffSourceIdentity;
}

export interface DiffLineRow {
  kind: "line";
  index: number;
  fileIndex: number;
  path: string;
  top: number;
  height: number;
  cells: [DiffCell] | [DiffCell | null, DiffCell | null];
  reviewHeight: number;
}

export interface DiffStatusRow {
  kind: "status";
  index: number;
  fileIndex: number;
  path: string;
  top: number;
  height: number;
  label: string;
}

export type DiffRow = DiffLineRow | DiffStatusRow;

export interface DiffFileSection {
  file: ParsedDiffFile;
  fileIndex: number;
  path: string;
  top: number;
  headerHeight: number;
  bodyTop: number;
  bodyHeight: number;
  bottom: number;
  gutterWidth: number;
  contentWidth: number;
  rowStart: number;
  rowEnd: number;
  isCollapsed: boolean;
}

export interface DiffDocumentModel {
  files: DiffFileSection[];
  rows: DiffRow[];
  height: number;
  lineHeight: number;
  layout: "unified" | "split";
  wrapLines: boolean;
  viewportWidth: number;
  reviewGeometryKey: string;
}

export interface TextMeasurer {
  measure(text: string, weight?: "regular" | "semibold"): number;
  measureAdvances?(graphemes: readonly string[]): number[];
  /** Same width as the last cumulative advance, without computing every position. */
  measureWidth?(graphemes: readonly string[]): number;
}

export interface BuildDiffDocumentModelInput {
  files: readonly ParsedDiffFile[];
  collapsedFilePaths: ReadonlySet<string>;
  layout: "unified" | "split";
  wrapLines: boolean;
  viewportWidth: number;
  typography: DiffTypography;
  measureText: TextMeasurer;
  palette: DiffPalette;
  reviewActions?: InlineReviewActions;
  labels: { binary: string; tooLarge: string };
  materializationWindow?: { top: number; height: number };
  /** Also measure the anchored row so relayout can restore its exact fragment. */
  materializationAnchor?: DiffScrollAnchor | null;
  /** A geometry-compatible model whose unchanged file measurements may be reused. */
  reuseFrom?: readonly DiffDocumentModel[];
}

export interface DiffCharacterPosition {
  fileIndex: number;
  rowIndex: number;
  cellIndex: number;
  side: "old" | "new";
  /** UTF-16 source offset within the canonical cell content. */
  sourceOffset: number;
}

export type DiffHit =
  | { kind: "header"; path: string }
  | {
      kind: "cell";
      target: ReviewableDiffTarget | null;
      position: DiffCharacterPosition;
      /** The grapheme under the pointer, which word gestures select from. */
      graphemeOffset: number;
    };

export interface DiffSelection {
  anchor: DiffCharacterPosition;
  focus: DiffCharacterPosition;
}

export type DiffScrollAnchor =
  | { kind: "header"; path: string; viewportDelta: number }
  | {
      kind: "text";
      path: string;
      sourceIdentity: DiffSourceIdentity;
      cellOffset: number;
      viewportDelta: number;
    };

export type DiffSurfaceProps = DiffDocumentProps & {
  palette: DiffPalette;
  headerTypography: DiffHeaderTypography;
  collapsedFilePaths: ReadonlySet<string>;
  onToggleFile: (path: string) => void;
  selectedPath: string | null;
  onSelectPath: (path: string) => void;
};
