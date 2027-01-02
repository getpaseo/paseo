import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ViewStyle } from "react-native";
import { DomOverlayScrollbar } from "@/components/ui/overlay-scrollbar/dom-overlay-scrollbar";
import { useStableEvent } from "@/hooks/use-stable-event";
import { InlineReviewAddButton, InlineReviewThread } from "@/review";
import type { ReviewableDiffTarget } from "@/utils/diff-layout";
import { useWorkspaceScreenModel } from "@/workspace/context";
import { DocumentFileHeader } from "./document-file-header";
import {
  diffInteractionWindowTop,
  diffMaterializationWindow,
  resolveVisibleFileSections,
} from "./header-layout";
import {
  hitTestDiffDocument,
  selectAllSource,
  selectCellSource,
  selectedSourceText,
} from "./hit-testing";
import { retainHorizontalOffsetMapForPaths } from "./horizontal-offsets";
import { HorizontalScroll } from "./horizontal-scroll.web";
import {
  buildDiffDocumentModel,
  captureScrollAnchor,
  FILE_HEADER_HEIGHT,
  resolveRelayoutScrollTop,
} from "./model";
import { paintWebFileHeader, paintWebViewport } from "./paint.web";
import {
  hasPointerDragStarted,
  lineSelectionForDrag,
  wordSelectionForDrag,
  type LineAtPosition,
  type WordAtPosition,
} from "./pointer-gesture";
import { DiffSourceContextMenu, useCopySourceText } from "./source-context-menu";
import {
  createMeasuredAdvances,
  createAdditiveAdvances,
  createChunkedWidthMeasurer,
  requiresShaping,
} from "./text-measurement";
import { maxDiffScrollTop, retainDiffViewport } from "./viewport";
import type {
  DiffCell,
  DiffCharacterPosition,
  DiffHit,
  DiffFileSection,
  DiffLineRow,
  DiffRow,
  DiffScrollState,
  DiffSelection,
  DiffSurfaceProps,
  DiffTypography,
  TextMeasurer,
} from "./types";
import { useDiffFocusRequest } from "./use-focus-request";
import { wordRangeAtOffset } from "./word-boundaries";

const DEFAULT_MONO_STACK = "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace";
const RESIZE_SETTLE_DELAY_MS = 120;

interface StickyHeaderCanvasSlot {
  section: HTMLDivElement | null;
  canvas: HTMLCanvasElement | null;
  file: DiffFileSection | null;
  active: boolean;
  width: number;
  ratio: number;
  palette: DiffSurfaceProps["palette"] | null;
  typography: DiffSurfaceProps["headerTypography"] | null;
}

const DIFF_LAYER = {
  canvas: 1,
  inlineStickyCanvas: 2,
  inlineHeaderSection: 3,
  reviewThread: 4,
  pinnedStickyCanvas: 5,
  pinnedHeaderSection: 6,
} as const;

function headerSectionHeight(
  file: Pick<DiffFileSection, "top" | "bottom" | "headerHeight">,
  documentHeight: number,
): number {
  return Math.min(documentHeight, file.bottom + file.headerHeight) - file.top;
}

function applyHeaderSectionLayer(section: HTMLDivElement, isPinned: boolean): void {
  section.style.zIndex = String(
    isPinned ? DIFF_LAYER.pinnedHeaderSection : DIFF_LAYER.inlineHeaderSection,
  );
}

function updatePinnedSectionOrder(input: {
  sections: Map<string, HTMLDivElement>;
  pinnedPathRef: React.MutableRefObject<string | null>;
  nextPath: string | null;
}): void {
  if (input.pinnedPathRef.current === input.nextPath) return;
  const previous = input.pinnedPathRef.current
    ? input.sections.get(input.pinnedPathRef.current)
    : undefined;
  if (previous) applyHeaderSectionLayer(previous, false);
  const next = input.nextPath ? input.sections.get(input.nextPath) : undefined;
  if (next) applyHeaderSectionLayer(next, true);
  input.pinnedPathRef.current = input.nextPath;
}

function paintStickyHeaderSlot(input: {
  slot: StickyHeaderCanvasSlot;
  file: DiffFileSection | null;
  isPinned: boolean;
  documentHeight: number;
  viewportWidth: number;
  ratio: number;
  palette: DiffSurfaceProps["palette"];
  typography: DiffSurfaceProps["headerTypography"];
  activePath: string | null;
}): void {
  const { slot, file, viewportWidth, ratio, palette, typography, activePath } = input;
  const { section, canvas } = slot;
  if (!section || !canvas) return;
  if (!file) {
    section.style.display = "none";
    slot.file = null;
    return;
  }

  section.style.display = "block";
  section.style.top = `${file.top}px`;
  section.style.height = `${headerSectionHeight(file, input.documentHeight)}px`;
  section.style.zIndex = String(
    input.isPinned ? DIFF_LAYER.pinnedStickyCanvas : DIFF_LAYER.inlineStickyCanvas,
  );
  section.dataset.diffStickyHeaderPath = file.path;
  const active = activePath === file.path;
  const canReusePaint =
    slot.file === file &&
    slot.active === active &&
    slot.width === viewportWidth &&
    slot.ratio === ratio &&
    slot.palette === palette &&
    slot.typography === typography;
  if (canReusePaint) return;

  const pixelWidth = Math.ceil(viewportWidth * ratio);
  const pixelHeight = Math.ceil(FILE_HEADER_HEIGHT * ratio);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  canvas.style.width = `${viewportWidth}px`;
  canvas.style.height = `${FILE_HEADER_HEIGHT}px`;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, viewportWidth, FILE_HEADER_HEIGHT);
  paintWebFileHeader({ context, file, palette, typography, viewportWidth, y: 0, activePath });
  slot.file = file;
  slot.active = active;
  slot.width = viewportWidth;
  slot.ratio = ratio;
  slot.palette = palette;
  slot.typography = typography;
}

function emptyStickyHeaderCanvasSlot(): StickyHeaderCanvasSlot {
  return {
    section: null,
    canvas: null,
    file: null,
    active: false,
    width: 0,
    ratio: 0,
    palette: null,
    typography: null,
  };
}

export function DiffSurface(props: DiffSurfaceProps) {
  const { t } = useTranslation();
  const workspaceCache = useWorkspaceScreenModel().diffDocuments;
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stickyHeaderSlotsRef = useRef<[StickyHeaderCanvasSlot, StickyHeaderCanvasSlot]>([
    emptyStickyHeaderCanvasSlot(),
    emptyStickyHeaderCanvasSlot(),
  ]);
  const headerSectionsRef = useRef(new Map<string, HTMLDivElement>());
  const pinnedSectionPathRef = useRef<string | null>(null);
  const canvasScratchRef = useRef<HTMLCanvasElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<ReturnType<typeof buildDiffDocumentModel> | null>(null);
  const previousModelRef = useRef<ReturnType<typeof buildDiffDocumentModel> | null>(null);
  const scrollTopRef = useRef(readInitialVerticalOffset(props.scrollStateRef));
  const placedReviewEditorRef = useRef<string | null>(null);
  const pendingScrollRestoreRef = useRef<number | null>(
    readPendingVerticalRestore(props.scrollStateRef),
  );
  const horizontalOffsetsRef = useRef(readInitialHorizontalOffsets(props.scrollStateRef));
  const selectionRef = useRef<DiffSelection | null>(null);
  const suppressNextTouchEndClickRef = useRef(false);
  const dragRef = useRef<{
    anchor: DiffSelection["anchor"];
    startX: number;
    startY: number;
    moved: boolean;
    dismissSelectionOnClick: boolean;
    granularity:
      | { kind: "character" }
      | { kind: "word"; anchor: WordAtPosition }
      | { kind: "line"; anchor: LineAtPosition };
    pointerType: string;
  } | null>(null);
  const frameRef = useRef<number | null>(null);
  const activeHeaderPathRef = useRef<string | null>(null);
  const resizeSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resizeReleaseFrameRef = useRef<number | null>(null);
  const resizePointerActiveRef = useRef(false);
  const pendingViewportRef = useRef({ width: 0, height: 0 });
  const forcePaintRef = useRef(true);
  const canvasWindowRef = useRef({ top: 0, height: 0 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [flippedReviewEditorKey, setFlippedReviewEditorKey] = useState<string | null>(null);
  const [fileWindowTop, setFileWindowTop] = useState(0);
  const [interactionFiles, setInteractionFiles] = useState<
    ReturnType<typeof buildDiffDocumentModel>["files"]
  >([]);
  const [hasSelection, setHasSelection] = useState(false);
  const [contextHit, setContextHit] = useState<Extract<DiffHit, { kind: "cell" }> | null>(null);
  const [hoveredAffordance, setHoveredAffordance] = useState<{
    hit: Extract<DiffHit, { kind: "cell" }>;
    left: number;
    top: number;
  } | null>(null);
  const hasHoveredAffordanceRef = useRef(false);
  const family = props.displayPreferences.monoFontFamily.trim() || DEFAULT_MONO_STACK;
  useLayoutEffect(() => {
    const stats = (window as typeof window & { __PASEO_DIFF_REACT_STATS__?: { commits: number } })
      .__PASEO_DIFF_REACT_STATS__;
    if (stats) stats.commits += 1;
  });
  const desiredTypography = useMemo<DiffTypography>(
    () => ({
      family,
      size: props.displayPreferences.codeFontSize,
      lineHeight: Math.round(props.displayPreferences.codeFontSize * 1.5),
    }),
    [family, props.displayPreferences.codeFontSize],
  );
  const typographyResource = useMemo(
    () =>
      workspaceCache.typography({
        typography: desiredTypography,
        load: async () => {
          await Promise.all([
            document.fonts.load(`400 ${desiredTypography.size}px ${desiredTypography.family}`),
            document.fonts.load(`600 ${desiredTypography.size}px ${desiredTypography.family}`),
            document.fonts.load(
              `400 ${props.headerTypography.size}px ${props.headerTypography.family}`,
            ),
            document.fonts.load(
              `400 ${props.headerTypography.statSize}px ${props.headerTypography.family}`,
            ),
          ]);
          await document.fonts.ready;
        },
        createMeasurer: () => createWebTextMeasurer(desiredTypography),
      }),
    [desiredTypography, props.headerTypography, workspaceCache],
  );
  const [readyTypographyResource, setReadyTypographyResource] = useState<ReturnType<
    typeof workspaceCache.typography
  > | null>(() => (typographyResource.isReady() ? typographyResource : null));
  const loadedTypography =
    readyTypographyResource === typographyResource ? typographyResource.typography : null;
  const measurement =
    readyTypographyResource === typographyResource ? typographyResource.measureText : null;
  const reviewActions = props.mode.kind === "working" ? props.mode.reviewActions : undefined;
  const reviewEditor = reviewActions?.editor ?? null;
  const reviewEditorKey = reviewEditor
    ? `${reviewEditor.target.key}:${reviewEditor.commentId ?? "new"}`
    : null;
  const model = useMemo(() => {
    if (!loadedTypography || !measurement) {
      return emptyDiffDocumentModel({
        layout: props.displayPreferences.layout,
        wrapLines: props.displayPreferences.wrapLines,
        viewportWidth: viewport.width,
        lineHeight: desiredTypography.lineHeight,
      });
    }
    const next = workspaceCache.buildModel({
      files: props.files,
      collapsedFilePaths: props.collapsedFilePaths,
      layout: props.displayPreferences.layout,
      wrapLines: props.displayPreferences.wrapLines,
      viewportWidth: viewport.width,
      typography: loadedTypography,
      measureText: measurement,
      palette: props.palette,
      reviewActions,
      labels: {
        binary: t("workspace.git.diff.binaryFile"),
        tooLarge: t("workspace.git.diff.tooLarge"),
      },
      materializationWindow: diffMaterializationWindow(fileWindowTop, viewport.height),
      materializationAnchor: previousModelRef.current
        ? captureScrollAnchor(previousModelRef.current, scrollTopRef.current)
        : null,
    });
    return next;
  }, [
    fileWindowTop,
    measurement,
    props.collapsedFilePaths,
    props.displayPreferences.layout,
    props.displayPreferences.wrapLines,
    props.files,
    props.palette,
    reviewActions,
    t,
    desiredTypography.lineHeight,
    loadedTypography,
    viewport.width,
    viewport.height,
    workspaceCache,
  ]);
  modelRef.current = model;

  const paintStickyHeaderPool = useCallback(
    (currentModel: ReturnType<typeof buildDiffDocumentModel>, scrollTop: number) => {
      const stickyFile = resolveVisibleFileSections({
        files: currentModel.files,
        scrollTop,
        viewportHeight: Math.max(1, viewport.height),
        overscan: 0,
      }).sticky;
      const pooledFiles = stickyFile
        ? [stickyFile, currentModel.files[stickyFile.fileIndex + 1]].filter(
            (file): file is DiffFileSection => file !== undefined,
          )
        : [];
      const ratio = window.devicePixelRatio || 1;
      updatePinnedSectionOrder({
        sections: headerSectionsRef.current,
        pinnedPathRef: pinnedSectionPathRef,
        nextPath: stickyFile?.path ?? null,
      });

      for (const [slotIndex, slot] of stickyHeaderSlotsRef.current.entries()) {
        const file = pooledFiles.find((candidate) => candidate.fileIndex % 2 === slotIndex) ?? null;
        paintStickyHeaderSlot({
          slot,
          file,
          isPinned: file !== null && file === stickyFile,
          documentHeight: currentModel.height,
          viewportWidth: viewport.width,
          ratio,
          palette: props.palette,
          typography: props.headerTypography,
          activePath: activeHeaderPathRef.current,
        });
      }
    },
    [props.headerTypography, props.palette, viewport.height, viewport.width],
  );

  const paint = useCallback(() => {
    frameRef.current = null;
    const canvas = canvasRef.current;
    const currentModel = modelRef.current;
    if (!canvas || !currentModel || currentModel.viewportWidth <= 0 || viewport.height <= 0) return;
    const desiredHeight = Math.min(
      Math.max(currentModel.height, viewport.height),
      viewport.height * 3,
    );
    const currentWindow = canvasWindowRef.current;
    const viewportTop = scrollTopRef.current;
    const viewportBottom = viewportTop + viewport.height;
    const safeInset = viewport.height / 2;
    const mustRecenter =
      currentWindow.height !== desiredHeight ||
      viewportTop < currentWindow.top + safeInset ||
      viewportBottom > currentWindow.top + currentWindow.height - safeInset;
    if (!forcePaintRef.current && !mustRecenter) return;
    const forceFullPaint = forcePaintRef.current;
    forcePaintRef.current = false;
    const canvasHeight = desiredHeight;
    const ratio = window.devicePixelRatio || 1;
    const requestedCanvasTop = mustRecenter
      ? Math.min(
          Math.max(0, viewportTop - viewport.height),
          Math.max(0, currentModel.height - canvasHeight),
        )
      : currentWindow.top;
    const canvasTop = Math.round(requestedCanvasTop * ratio) / ratio;
    canvasWindowRef.current = { top: canvasTop, height: canvasHeight };
    const pixelWidth = Math.ceil(currentModel.viewportWidth * ratio);
    const pixelHeight = Math.ceil(canvasHeight * ratio);
    const resized = canvas.width !== pixelWidth || canvas.height !== pixelHeight;
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    canvas.style.width = `${currentModel.viewportWidth}px`;
    canvas.style.top = `${canvasTop}px`;
    canvas.style.height = `${canvasHeight}px`;
    const context = canvas.getContext("2d");
    if (!context) return;
    if (!measurement || !loadedTypography) return;
    const { paintTop, paintHeight } = shiftCanvasPixels({
      canvas,
      scratch:
        canvasScratchRef.current ?? (canvasScratchRef.current = document.createElement("canvas")),
      context,
      currentTop: currentWindow.top,
      nextTop: canvasTop,
      canvasHeight,
      pixelWidth,
      pixelHeight,
      ratio,
      canReuse: !forceFullPaint && !resized && currentWindow.height === canvasHeight,
    });
    paintWebViewport({
      context,
      model: currentModel,
      palette: props.palette,
      typography: loadedTypography,
      headerTypography: props.headerTypography,
      measureText: measurement,
      scrollTop: canvasTop,
      viewportWidth: currentModel.viewportWidth,
      viewportHeight: canvasHeight,
      horizontalOffsets: horizontalOffsetsRef.current,
      selection: selectionRef.current,
      activeHeaderPath: activeHeaderPathRef.current,
      devicePixelRatio: ratio,
      paintTop,
      paintHeight,
    });
  }, [loadedTypography, measurement, props.headerTypography, props.palette, viewport.height]);
  const schedulePaint = useCallback(
    (force = true) => {
      if (force) forcePaintRef.current = true;
      if (frameRef.current === null) frameRef.current = requestAnimationFrame(paint);
    },
    [paint],
  );
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const commitPendingViewport = () =>
      setViewport((current) => retainDiffViewport(current, pendingViewportRef.current));
    const clearResizeSettleTimer = () => {
      if (resizeSettleTimerRef.current === null) return;
      clearTimeout(resizeSettleTimerRef.current);
      resizeSettleTimerRef.current = null;
    };
    const handlePointerDown = () => {
      resizePointerActiveRef.current = true;
      clearResizeSettleTimer();
    };
    const handlePointerEnd = () => {
      if (!resizePointerActiveRef.current) return;
      resizePointerActiveRef.current = false;
      if (resizeReleaseFrameRef.current !== null) {
        cancelAnimationFrame(resizeReleaseFrameRef.current);
      }
      resizeReleaseFrameRef.current = requestAnimationFrame(() => {
        resizeReleaseFrameRef.current = null;
        commitPendingViewport();
      });
    };
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const nextViewport = { width: entry.contentRect.width, height: entry.contentRect.height };
      pendingViewportRef.current = nextViewport;
      if (resizePointerActiveRef.current) return;
      setViewport((currentViewport) =>
        currentViewport.width > 0 && currentViewport.height > 0
          ? currentViewport
          : retainDiffViewport(currentViewport, nextViewport),
      );
      clearResizeSettleTimer();
      resizeSettleTimerRef.current = setTimeout(() => {
        resizeSettleTimerRef.current = null;
        commitPendingViewport();
      }, RESIZE_SETTLE_DELAY_MS);
    });
    observer.observe(root);
    window.addEventListener("pointerdown", handlePointerDown, { capture: true });
    window.addEventListener("pointerup", handlePointerEnd, { capture: true });
    window.addEventListener("pointercancel", handlePointerEnd, { capture: true });
    return () => {
      observer.disconnect();
      clearResizeSettleTimer();
      if (resizeReleaseFrameRef.current !== null)
        cancelAnimationFrame(resizeReleaseFrameRef.current);
      window.removeEventListener("pointerdown", handlePointerDown, { capture: true });
      window.removeEventListener("pointerup", handlePointerEnd, { capture: true });
      window.removeEventListener("pointercancel", handlePointerEnd, { capture: true });
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    if (typographyResource.isReady()) {
      setReadyTypographyResource(typographyResource);
      return;
    }
    setReadyTypographyResource(null);
    void typographyResource.load().then(() => {
      if (!cancelled) setReadyTypographyResource(typographyResource);
      return undefined;
    });
    return () => {
      cancelled = true;
    };
  }, [typographyResource]);
  const externalScrollStateRef = props.scrollStateRef;
  const contentInsetBottom = props.contentInsetBottom ?? 0;
  useLayoutEffect(() => {
    const previous = previousModelRef.current;
    const scroll = scrollRef.current;
    const pendingRestore = pendingScrollRestoreRef.current;
    if (pendingRestore !== null && scroll && model.height > 0 && viewport.width > 0) {
      const target = Math.min(
        pendingRestore,
        maxDiffScrollTop(model.height, viewport.height, contentInsetBottom),
      );
      scroll.scrollTop = target;
      scrollTopRef.current = scroll.scrollTop;
      if (externalScrollStateRef) externalScrollStateRef.current.verticalOffset = scroll.scrollTop;
      pendingScrollRestoreRef.current = null;
    } else if (previous && scroll && previous !== model) {
      const nextScrollTop = resolveRelayoutScrollTop(previous, model, scroll.scrollTop);
      scrollTopRef.current = nextScrollTop;
      scroll.scrollTop = nextScrollTop;
      if (externalScrollStateRef) externalScrollStateRef.current.verticalOffset = nextScrollTop;
    }
    previousModelRef.current = model;
  }, [contentInsetBottom, externalScrollStateRef, model, viewport.height, viewport.width]);
  useLayoutEffect(() => {
    if (!reviewEditor || !reviewEditorKey) {
      placedReviewEditorRef.current = null;
      if (flippedReviewEditorKey !== null) setFlippedReviewEditorKey(null);
      return;
    }
    if (placedReviewEditorRef.current === reviewEditorKey) return;
    const target = reviewEditor.target;
    const row = model.rows.find(
      (candidate: DiffRow): candidate is DiffLineRow =>
        candidate.kind === "line" &&
        candidate.cells.some(
          (cell) =>
            cell?.reviewTarget &&
            cell.reviewTarget.filePath === target.filePath &&
            cell.reviewTarget.side === target.side &&
            cell.reviewTarget.lineNumber === target.lineNumber,
        ),
    );
    const scroller = scrollRef.current;
    if (!row || !scroller) return;
    placedReviewEditorRef.current = reviewEditorKey;
    const viewportTop = scrollTopRef.current;
    const threadTop = row.top + row.height - row.reviewHeight;
    const overflowsBelow = threadTop + row.reviewHeight > viewportTop + viewport.height;
    const fitsAbove = row.top - row.reviewHeight >= viewportTop;
    const flip = overflowsBelow && fitsAbove;
    setFlippedReviewEditorKey(flip ? reviewEditorKey : null);
    if (!overflowsBelow || flip) return;
    // The thread does not fit above the clicked line: keep it below and scroll just enough
    // to reveal the whole thread while the clicked line stays inside the viewport.
    const deficit = threadTop + row.reviewHeight - (viewportTop + viewport.height);
    const maxDelta = Math.max(0, row.top - viewportTop - 8);
    // A wrapped line can be taller than the viewport: holding its top edge in view would leave
    // the thread and its editor offscreen, so reveal the whole thread when it fits instead.
    const revealThread =
      maxDelta < deficit && row.height > viewport.height && row.reviewHeight <= viewport.height;
    const delta = revealThread ? deficit : Math.min(deficit, maxDelta);
    if (delta <= 0) return;
    scroller.scrollTop = viewportTop + delta;
    scrollTopRef.current = scroller.scrollTop;
    if (externalScrollStateRef) externalScrollStateRef.current.verticalOffset = scroller.scrollTop;
  }, [
    externalScrollStateRef,
    flippedReviewEditorKey,
    model,
    reviewEditor,
    reviewEditorKey,
    viewport.height,
  ]);
  useLayoutEffect(() => {
    horizontalOffsetsRef.current = retainHorizontalOffsetMapForPaths(
      horizontalOffsetsRef.current,
      props.files.map((file) => file.path),
    );
    if (externalScrollStateRef) {
      externalScrollStateRef.current.horizontalOffsets = Object.fromEntries(
        horizontalOffsetsRef.current,
      );
    }
  }, [externalScrollStateRef, props.files]);
  const updateInteractionFiles = useCallback(
    (scrollTop: number) => {
      const windowTop = diffInteractionWindowTop(scrollTop, viewport.height);
      setFileWindowTop((current) => (current === windowTop ? current : windowTop));
      const next = resolveVisibleFileSections({
        files: model.files,
        scrollTop: windowTop,
        viewportHeight: viewport.height,
        overscan: viewport.height * 2,
      }).files;
      setInteractionFiles((current) =>
        current.length === next.length && current[0] === next[0] && current.at(-1) === next.at(-1)
          ? current
          : next,
      );
    },
    [model.files, viewport.height],
  );
  useLayoutEffect(() => {
    schedulePaint();
    paintStickyHeaderPool(model, scrollTopRef.current);
    updateInteractionFiles(scrollTopRef.current);
  }, [model, paintStickyHeaderPool, schedulePaint, updateInteractionFiles]);
  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      // Fast Refresh preserves refs while rerunning effects. Release ownership of the canceled
      // request so the refreshed renderer can schedule its first paint.
      frameRef.current = null;
    },
    [],
  );
  const scrollToFile = useCallback(
    (file: DiffFileSection) => {
      if (!scrollRef.current) return false;
      pendingScrollRestoreRef.current = null;
      scrollRef.current.scrollTop = file.top;
      scrollTopRef.current = scrollRef.current.scrollTop;
      if (externalScrollStateRef) {
        externalScrollStateRef.current.verticalOffset = scrollRef.current.scrollTop;
      }
      return true;
    },
    [externalScrollStateRef],
  );
  useDiffFocusRequest({
    mode: props.mode,
    files: model.files,
    collapsedFilePaths: props.collapsedFilePaths,
    onToggleFile: props.onToggleFile,
    scrollToFile,
  });

  const handleVerticalScroll = useCallback(
    (scrollElement: HTMLDivElement) => {
      const scrollTop = scrollElement.scrollTop;
      scrollTopRef.current = scrollTop;
      if (externalScrollStateRef) externalScrollStateRef.current.verticalOffset = scrollTop;
      const clearedActiveHeader = activeHeaderPathRef.current !== null;
      if (clearedActiveHeader) {
        activeHeaderPathRef.current = null;
        schedulePaint();
      }
      updateInteractionFiles(scrollTop);
      if (hasHoveredAffordanceRef.current) {
        hasHoveredAffordanceRef.current = false;
        setHoveredAffordance(null);
      }
      const currentModel = modelRef.current;
      if (currentModel) paintStickyHeaderPool(currentModel, scrollTop);
      const currentWindow = canvasWindowRef.current;
      if (!currentModel || currentWindow.height === 0) {
        schedulePaint(false);
        return;
      }
      const viewportBottom = scrollTop + viewport.height;
      const safeInset = viewport.height / 2;
      const crossedSafeInset =
        scrollTop < currentWindow.top + safeInset ||
        viewportBottom > currentWindow.top + currentWindow.height - safeInset;
      if (!crossedSafeInset) return;
      const requestedTop = Math.min(
        Math.max(0, scrollTop - viewport.height),
        Math.max(0, currentModel.height - currentWindow.height),
      );
      const ratio = window.devicePixelRatio || 1;
      const nextTop = Math.round(requestedTop * ratio) / ratio;
      if (nextTop !== currentWindow.top) schedulePaint(false);
    },
    [
      externalScrollStateRef,
      paintStickyHeaderPool,
      schedulePaint,
      updateInteractionFiles,
      viewport.height,
    ],
  );
  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const onScroll = () => handleVerticalScroll(scroll);
    scroll.addEventListener("scroll", onScroll, { passive: true });
    return () => scroll.removeEventListener("scroll", onScroll);
  }, [handleVerticalScroll]);
  const handleHorizontalScroll = useCallback(
    (path: string, offset: number) => {
      horizontalOffsetsRef.current.set(path, offset);
      if (externalScrollStateRef) {
        externalScrollStateRef.current.horizontalOffsets = Object.fromEntries(
          horizontalOffsetsRef.current,
        );
      }
      schedulePaint();
    },
    [externalScrollStateRef, schedulePaint],
  );
  const pointHitAt = useCallback((clientX: number, clientY: number) => {
    const currentModel = modelRef.current;
    const root = rootRef.current;
    if (!currentModel || !root) return null;
    const bounds = root.getBoundingClientRect();
    const x = clientX - bounds.left;
    const documentY = clientY - bounds.top + scrollTopRef.current;
    const file = currentModel.files.find(
      (entry) => entry.top <= documentY && documentY < entry.bottom,
    );
    return hitTestDiffDocument({
      model: currentModel,
      x,
      documentY,
      horizontalOffset: file ? (horizontalOffsetsRef.current.get(file.path) ?? 0) : 0,
      scrollTop: scrollTopRef.current,
    });
  }, []);
  const pointHit = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => pointHitAt(event.clientX, event.clientY),
    [pointHitAt],
  );
  const setSelection = useStableEvent((selection: DiffSelection | null) => {
    selectionRef.current = selection;
    const currentModel = modelRef.current;
    setHasSelection(
      Boolean(selection && currentModel && selectedSourceText(currentModel, selection).length > 0),
    );
    schedulePaint();
  });
  // Source and code-layout changes invalidate selection coordinates. A new
  // repaint callback (header typography, palette, viewport height) does not.
  useEffect(() => {
    dragRef.current = null;
    setSelection(null);
  }, [
    props.collapsedFilePaths,
    props.displayPreferences.layout,
    props.files,
    desiredTypography,
    setSelection,
  ]);
  const cellAt = useCallback((position: DiffCharacterPosition): DiffCell | null => {
    const currentModel = modelRef.current;
    if (!currentModel) return null;
    const row = currentModel.rows[position.rowIndex];
    return row?.kind === "line" ? row.cells[position.cellIndex] : null;
  }, []);
  const wordAt = useCallback(
    (hit: Extract<DiffHit, { kind: "cell" }>): WordAtPosition | null => {
      const cell = cellAt(hit.position);
      if (!cell) return null;
      return {
        position: { ...hit.position, sourceOffset: hit.graphemeOffset },
        word: wordRangeAtOffset(cell.content, hit.graphemeOffset),
      };
    },
    [cellAt],
  );
  const lineAt = useCallback(
    (hit: Extract<DiffHit, { kind: "cell" }>): LineAtPosition | null => {
      const cell = cellAt(hit.position);
      if (!cell) return null;
      return { position: hit.position, end: cell.content.length };
    },
    [cellAt],
  );
  const pointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      suppressNextTouchEndClickRef.current = false;
      if (event.button !== 0) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          '[data-diff-header="true"], [data-diff-review="true"], [role="menuitem"], button, input, textarea',
        )
      )
        return;
      const hit = pointHit(event);
      const hadSelection = selectionRef.current !== null;
      if (hadSelection) setSelection(null);
      if (hit?.kind !== "cell") return;
      dragRef.current = {
        anchor: hit.position,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        dismissSelectionOnClick: hadSelection,
        granularity: { kind: "character" },
        pointerType: event.pointerType,
      };
      setSelection({ anchor: hit.position, focus: hit.position });
      event.currentTarget.focus();
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [pointHit, setSelection],
  );
  // The native click count honors the OS double-click setting and arrives on the
  // second mousedown, after pointerdown has opened the character drag.
  const mouseDown = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || event.button !== 0 || event.detail < 2 || drag.pointerType === "touch") return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest(
          '[data-diff-header="true"], [data-diff-review="true"], [role="menuitem"], button, input, textarea',
        )
      )
        return;
      const hit = pointHitAt(event.clientX, event.clientY);
      if (hit?.kind !== "cell") return;
      if (event.detail >= 3) {
        const lineAnchor = lineAt(hit);
        if (!lineAnchor) return;
        drag.granularity = { kind: "line", anchor: lineAnchor };
        drag.dismissSelectionOnClick = false;
        setSelection(lineSelectionForDrag({ anchor: lineAnchor, focus: lineAnchor }));
        return;
      }
      const wordAnchor = wordAt(hit);
      if (!wordAnchor) return;
      drag.granularity = { kind: "word", anchor: wordAnchor };
      drag.dismissSelectionOnClick = false;
      setSelection(wordSelectionForDrag({ anchor: wordAnchor, focus: wordAnchor }));
    },
    [lineAt, pointHitAt, setSelection, wordAt],
  );
  const updateActiveHeader = useCallback(
    (target: EventTarget | null) => {
      const header =
        target instanceof Element ? target.closest<HTMLElement>("[data-diff-header]") : null;
      const activeHeaderPath = header?.dataset.diffHeaderPath ?? null;
      if (activeHeaderPathRef.current === activeHeaderPath) return;
      activeHeaderPathRef.current = activeHeaderPath;
      const currentModel = modelRef.current;
      if (currentModel) paintStickyHeaderPool(currentModel, scrollTopRef.current);
      schedulePaint();
    },
    [paintStickyHeaderPool, schedulePaint],
  );
  const updateHoveredAffordance = useCallback(
    (hit: Extract<DiffHit, { kind: "cell" }>, clientX: number) => {
      const row = modelRef.current?.rows[hit.position.rowIndex];
      const file = modelRef.current?.files[hit.position.fileIndex];
      const sideIndex =
        row?.kind === "line" && row.cells.length === 2 && hit.position.side === "new" ? 1 : 0;
      if (row && file) {
        const columnWidth = viewport.width / (row.kind === "line" ? row.cells.length : 1);
        const gutterBorder = sideIndex * columnWidth + file.gutterWidth;
        const rootBounds = rootRef.current?.getBoundingClientRect();
        const pointerX = rootBounds ? clientX - rootBounds.left : Number.NaN;
        if (hit.target && Number.isFinite(pointerX)) {
          hasHoveredAffordanceRef.current = true;
          setHoveredAffordance({
            hit,
            left: gutterBorder - 12,
            top: row.top - scrollTopRef.current + (modelRef.current!.lineHeight - 22) / 2,
          });
          return;
        }
      }
      hasHoveredAffordanceRef.current = false;
      setHoveredAffordance(null);
    },
    [viewport.width],
  );
  const pointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      updateActiveHeader(event.target);
      const drag = dragRef.current;
      if (drag) {
        drag.moved = hasPointerDragStarted({
          startX: drag.startX,
          startY: drag.startY,
          x: event.clientX,
          y: event.clientY,
          alreadyDragging: drag.moved,
        });
      }
      const hit = isReviewThreadTarget(event.target) ? null : pointHit(event);
      if (hit?.kind === "cell") {
        updateHoveredAffordance(hit, event.clientX);
      } else {
        hasHoveredAffordanceRef.current = false;
        setHoveredAffordance(null);
      }
      if (!drag || hit?.kind !== "cell") return;
      if (drag.granularity.kind === "word") {
        const focusWord = wordAt(hit);
        if (focusWord) {
          setSelection(wordSelectionForDrag({ anchor: drag.granularity.anchor, focus: focusWord }));
        }
        return;
      }
      if (drag.granularity.kind === "line") {
        const focusLine = lineAt(hit);
        if (focusLine) {
          setSelection(lineSelectionForDrag({ anchor: drag.granularity.anchor, focus: focusLine }));
        }
        return;
      }
      setSelection({ anchor: drag.anchor, focus: hit.position });
    },
    [lineAt, pointHit, setSelection, updateActiveHeader, updateHoveredAffordance, wordAt],
  );
  const pointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      const hit = pointHit(event);
      dragRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const moved = drag
        ? hasPointerDragStarted({
            startX: drag.startX,
            startY: drag.startY,
            x: event.clientX,
            y: event.clientY,
            alreadyDragging: drag.moved,
          })
        : false;
      if (drag && !moved && drag.dismissSelectionOnClick) {
        setSelection(null);
        return;
      }
      if (
        event.pointerType === "touch" &&
        drag &&
        !moved &&
        hit?.kind === "cell" &&
        hit.target &&
        reviewActions
      ) {
        // Prevent the browser's delayed compatibility click from landing on a review sheet
        // mounted above the diff before the touch gesture finishes.
        suppressNextTouchEndClickRef.current = true;
        setSelection(null);
        reviewActions.onStartComment(hit.target);
      }
    },
    [pointHit, reviewActions, setSelection],
  );
  const touchEnd = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    if (!suppressNextTouchEndClickRef.current) return;
    suppressNextTouchEndClickRef.current = false;
    if (event.cancelable) {
      event.preventDefault();
    }
  }, []);
  const cancelPointer = useCallback(() => {
    dragRef.current = null;
  }, []);
  const abortTouch = useCallback(() => {
    suppressNextTouchEndClickRef.current = false;
    dragRef.current = null;
  }, []);
  const pointerLeave = useCallback(() => updateActiveHeader(null), [updateActiveHeader]);
  const copy = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      if (!selectionRef.current) return;
      event.clipboardData.setData("text/plain", selectedSourceText(model, selectionRef.current));
      event.preventDefault();
    },
    [model],
  );
  const prepareContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const hit = pointHitAt(event.clientX, event.clientY);
      setContextHit(hit?.kind === "cell" ? hit : null);
    },
    [pointHitAt],
  );
  const writeSourceText = useCopySourceText();
  const copySelectedSource = useCallback(() => {
    const currentModel = modelRef.current;
    const selection = selectionRef.current;
    if (currentModel && selection) writeSourceText(selectedSourceText(currentModel, selection));
  }, [writeSourceText]);
  const copyContextLine = useCallback(() => {
    const currentModel = modelRef.current;
    if (!currentModel || !contextHit) return;
    const selection = selectCellSource(currentModel, contextHit.position);
    writeSourceText(selectedSourceText(currentModel, selection));
  }, [contextHit, writeSourceText]);
  const selectAll = useCallback(() => {
    const currentModel = modelRef.current;
    if (currentModel) {
      setSelection(
        selectAllSource(currentModel, contextHit?.position ?? selectionRef.current?.focus),
      );
    }
  }, [contextHit?.position, setSelection]);
  const keyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('input, textarea, [contenteditable="true"]')
      ) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        selectAll();
        return;
      }
      if (event.key === "Escape" && selectionRef.current) {
        event.preventDefault();
        setSelection(null);
      }
    },
    [selectAll, setSelection],
  );
  const rootStyle = useMemo<React.CSSProperties>(
    () => ({ ...ROOT_STYLE, background: props.palette.surface }),
    [props.palette.surface],
  );
  const contentStyle = useMemo<React.CSSProperties>(
    () => ({
      ...CONTENT_STYLE,
      height: Math.max(model.height, viewport.height) + contentInsetBottom,
    }),
    [contentInsetBottom, model.height, viewport.height],
  );
  const affordanceStyle = useMemo<ViewStyle>(
    () => ({
      ...AFFORDANCE_STYLE,
      left: hoveredAffordance?.left ?? 0,
      top: hoveredAffordance?.top ?? 0,
    }),
    [hoveredAffordance?.left, hoveredAffordance?.top],
  );
  const addHoveredComment = useCallback(() => {
    const target = hoveredAffordance?.hit.target;
    if (target) reviewActions?.onStartComment(target);
  }, [hoveredAffordance?.hit.target, reviewActions]);
  const canvasStyle = useMemo<React.CSSProperties>(
    () => ({
      ...CANVAS_STYLE,
      fontFamily: (loadedTypography ?? desiredTypography).family,
      fontSize: (loadedTypography ?? desiredTypography).size,
    }),
    [desiredTypography, loadedTypography],
  );

  const surface = (
    <div data-testid="git-diff-canvas-root" ref={rootRef} style={rootStyle}>
      <div
        ref={scrollRef}
        data-testid="git-diff-scroll"
        data-overlay-scrollbar="true"
        tabIndex={0}
        onPointerDown={pointerDown}
        onMouseDown={mouseDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onTouchEnd={touchEnd}
        onPointerCancel={abortTouch}
        onTouchCancel={abortTouch}
        onLostPointerCapture={cancelPointer}
        onPointerLeave={pointerLeave}
        onContextMenu={prepareContextMenu}
        onCopy={copy}
        onKeyDown={keyDown}
        style={SCROLL_STYLE}
      >
        <div style={contentStyle} onMouseDown={preventDocumentMouseSelection}>
          <canvas ref={canvasRef} data-testid="git-diff-canvas" style={canvasStyle} />
          <StickyHeaderCanvasSlotView slotsRef={stickyHeaderSlotsRef} slotIndex={0} />
          <StickyHeaderCanvasSlotView slotsRef={stickyHeaderSlotsRef} slotIndex={1} />
          {interactionFiles.map((file) => (
            <WebFileHeaderSection
              key={file.path}
              file={file}
              documentHeight={model.height}
              sectionsRef={headerSectionsRef}
              pinnedPathRef={pinnedSectionPathRef}
            >
              <DocumentFileHeader
                file={file}
                selectedPath={props.selectedPath}
                mode={props.mode}
                onToggleFile={props.onToggleFile}
                onSelectPath={props.onSelectPath}
                canvasRendered
              />
            </WebFileHeaderSection>
          ))}
          {interactionFiles
            .filter((file) => !file.isCollapsed && !model.wrapLines)
            .map((file) => (
              <HorizontalScroll
                key={file.path}
                file={file}
                initialOffset={horizontalOffsetsRef.current.get(file.path) ?? 0}
                onScroll={handleHorizontalScroll}
              />
            ))}
          {props.mode.kind === "working" && reviewActions
            ? model.rows.map((row) => {
                if (row.kind !== "line" || row.reviewHeight === 0) return null;
                const columnWidth = model.viewportWidth / row.cells.length;
                return row.cells.map((cell, index) => {
                  if (!cell?.reviewTarget) return null;
                  const comments = reviewActions.commentsByTarget.get(cell.reviewTarget.key) ?? [];
                  const hasEditor =
                    reviewActions.editor?.target.filePath === cell.reviewTarget.filePath &&
                    reviewActions.editor.target.side === cell.reviewTarget.side &&
                    reviewActions.editor.target.lineNumber === cell.reviewTarget.lineNumber;
                  if (comments.length === 0 && !hasEditor) return null;
                  const threadTop = row.top + row.height - row.reviewHeight;
                  const top =
                    hasEditor && flippedReviewEditorKey === reviewEditorKey
                      ? row.top - row.reviewHeight
                      : threadTop;
                  return (
                    <WebReviewThread
                      key={cell.reviewTarget.key}
                      target={cell.reviewTarget}
                      actions={reviewActions}
                      top={top}
                      left={index * columnWidth}
                      width={columnWidth}
                      height={row.reviewHeight}
                      pinToViewport={!model.wrapLines}
                    />
                  );
                });
              })
            : null}
        </div>
      </div>
      <DomOverlayScrollbar scrollContainerRef={scrollRef} onUserScrollUp={noop} />
      {hoveredAffordance?.hit.target && reviewActions ? (
        <InlineReviewAddButton onPress={addHoveredComment} style={affordanceStyle} />
      ) : null}
    </div>
  );

  return (
    <DiffSourceContextMenu
      canCopy={hasSelection}
      canCopyLine={contextHit !== null}
      onCopy={copySelectedSource}
      onCopyLine={copyContextLine}
      onSelectAll={selectAll}
    >
      {surface}
    </DiffSourceContextMenu>
  );
}

function StickyHeaderCanvasSlotView({
  slotsRef,
  slotIndex,
}: {
  slotsRef: React.RefObject<[StickyHeaderCanvasSlot, StickyHeaderCanvasSlot]>;
  slotIndex: 0 | 1;
}) {
  const setSection = useCallback(
    (section: HTMLDivElement | null) => {
      slotsRef.current[slotIndex].section = section;
    },
    [slotIndex, slotsRef],
  );
  const setCanvas = useCallback(
    (canvas: HTMLCanvasElement | null) => {
      slotsRef.current[slotIndex].canvas = canvas;
    },
    [slotIndex, slotsRef],
  );
  return (
    <div ref={setSection} style={STICKY_CANVAS_SECTION_STYLE}>
      <canvas
        ref={setCanvas}
        data-testid={`git-diff-sticky-header-${slotIndex}`}
        style={STICKY_CANVAS_STYLE}
      />
    </div>
  );
}

function shiftCanvasPixels(input: {
  canvas: HTMLCanvasElement;
  scratch: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  currentTop: number;
  nextTop: number;
  canvasHeight: number;
  pixelWidth: number;
  pixelHeight: number;
  ratio: number;
  canReuse: boolean;
}): { paintTop: number; paintHeight: number } {
  const delta = input.nextTop - input.currentTop;
  if (!input.canReuse || delta === 0 || Math.abs(delta) >= input.canvasHeight) {
    return { paintTop: 0, paintHeight: input.canvasHeight };
  }
  const deltaPixels = Math.round(Math.abs(delta) * input.ratio);
  const overlapPixels = input.pixelHeight - deltaPixels;
  if (input.scratch.width !== input.pixelWidth) input.scratch.width = input.pixelWidth;
  if (input.scratch.height !== input.pixelHeight) input.scratch.height = input.pixelHeight;
  const scratchContext = input.scratch.getContext("2d");
  if (!scratchContext) return { paintTop: 0, paintHeight: input.canvasHeight };
  scratchContext.setTransform(1, 0, 0, 1, 0, 0);
  scratchContext.globalCompositeOperation = "copy";
  scratchContext.drawImage(input.canvas, 0, 0);
  input.context.setTransform(1, 0, 0, 1, 0, 0);
  if (delta > 0) {
    input.context.drawImage(
      input.scratch,
      0,
      deltaPixels,
      input.pixelWidth,
      overlapPixels,
      0,
      0,
      input.pixelWidth,
      overlapPixels,
    );
    return { paintTop: input.canvasHeight - Math.abs(delta), paintHeight: Math.abs(delta) };
  }
  input.context.drawImage(
    input.scratch,
    0,
    0,
    input.pixelWidth,
    overlapPixels,
    0,
    deltaPixels,
    input.pixelWidth,
    overlapPixels,
  );
  return { paintTop: 0, paintHeight: Math.abs(delta) };
}

function WebFileHeaderSection({
  file,
  documentHeight,
  sectionsRef,
  pinnedPathRef,
  children,
}: {
  file: ReturnType<typeof buildDiffDocumentModel>["files"][number];
  documentHeight: number;
  sectionsRef: React.RefObject<Map<string, HTMLDivElement>>;
  pinnedPathRef: React.RefObject<string | null>;
  children: React.ReactNode;
}) {
  const registerSection = useCallback(
    (node: HTMLDivElement | null) => {
      if (node) {
        sectionsRef.current.set(file.path, node);
        applyHeaderSectionLayer(node, pinnedPathRef.current === file.path);
      } else {
        sectionsRef.current.delete(file.path);
      }
    },
    [file.path, pinnedPathRef, sectionsRef],
  );
  const style = useMemo<React.CSSProperties>(
    () => ({
      ...FILE_SECTION_STYLE,
      top: file.top,
      height: headerSectionHeight(file, documentHeight),
    }),
    [documentHeight, file],
  );
  const bodyMarkerStyle = useMemo<React.CSSProperties>(
    () => ({
      ...BODY_MARKER_STYLE,
      height: Math.max(0, file.bottom - file.bodyTop),
    }),
    [file.bodyTop, file.bottom],
  );
  return (
    <div ref={registerSection} style={style} onContextMenu={stopContextMenuPropagation}>
      <div
        data-diff-header="true"
        data-diff-header-path={file.path}
        style={STICKY_HEADER_STYLE}
        onMouseDown={preventDocumentMouseSelection}
      >
        {children}
      </div>
      <div data-testid={`diff-file-${file.fileIndex}-body`} style={bodyMarkerStyle} />
    </div>
  );
}

function isReviewThreadTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-diff-review="true"]') !== null;
}

function preventDocumentMouseSelection(event: React.MouseEvent): void {
  if (event.detail < 2) return;
  const target = event.target;
  if (target instanceof Element && target.closest('[data-diff-review="true"]')) return;
  event.preventDefault();
  window.getSelection()?.removeAllRanges();
}

function WebReviewThread({
  target,
  actions,
  top,
  left,
  width,
  height,
  pinToViewport,
}: {
  target: ReviewableDiffTarget;
  actions: NonNullable<Extract<DiffSurfaceProps["mode"], { kind: "working" }>["reviewActions"]>;
  top: number;
  left: number;
  width: number;
  height: number;
  pinToViewport: boolean;
}) {
  const style = useMemo<React.CSSProperties>(
    () => ({ ...REVIEW_STYLE, top, left, width, height }),
    [height, left, top, width],
  );
  return (
    <div style={style} data-diff-review="true" onContextMenu={stopContextMenuPropagation}>
      <InlineReviewThread
        reviewTarget={target}
        reviewActions={actions}
        height={height}
        viewportWidth={width}
        pinToViewport={pinToViewport}
      />
    </div>
  );
}

function stopContextMenuPropagation(event: React.MouseEvent): void {
  event.stopPropagation();
}

const ROOT_STYLE: React.CSSProperties = {
  position: "relative",
  flex: 1,
  minHeight: 0,
  overflow: "hidden",
};
const SCROLL_STYLE: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  zIndex: 2,
  overflowY: "auto",
  overflowX: "hidden",
  scrollbarWidth: "none",
  cursor: "text",
};

function readInitialVerticalOffset(scrollStateRef?: { current: DiffScrollState }): number {
  return scrollStateRef?.current.verticalOffset ?? 0;
}

function readPendingVerticalRestore(scrollStateRef?: { current: DiffScrollState }): number | null {
  const offset = scrollStateRef?.current.verticalOffset ?? 0;
  return offset > 0 ? offset : null;
}

function readInitialHorizontalOffsets(scrollStateRef?: {
  current: DiffScrollState;
}): Map<string, number> {
  return new Map<string, number>(Object.entries(scrollStateRef?.current.horizontalOffsets ?? {}));
}

function noop(): void {}
const CONTENT_STYLE: React.CSSProperties = {
  position: "relative",
  width: "100%",
  userSelect: "none",
};
const FILE_SECTION_STYLE: React.CSSProperties = {
  position: "absolute",
  left: 0,
  right: 0,
  zIndex: DIFF_LAYER.inlineHeaderSection,
  pointerEvents: "none",
  userSelect: "none",
};
const STICKY_CANVAS_SECTION_STYLE: React.CSSProperties = {
  position: "absolute",
  display: "none",
  left: 0,
  right: 0,
  zIndex: DIFF_LAYER.inlineStickyCanvas,
  pointerEvents: "none",
};
const STICKY_CANVAS_STYLE: React.CSSProperties = {
  position: "sticky",
  top: 0,
  display: "block",
  pointerEvents: "none",
};
const STICKY_HEADER_STYLE: React.CSSProperties = {
  position: "sticky",
  top: 0,
  pointerEvents: "auto",
  userSelect: "none",
};
const BODY_MARKER_STYLE: React.CSSProperties = {
  position: "absolute",
  top: FILE_HEADER_HEIGHT,
  left: 0,
  right: 0,
  pointerEvents: "none",
};
const REVIEW_STYLE: React.CSSProperties = {
  position: "absolute",
  zIndex: DIFF_LAYER.reviewThread,
  userSelect: "text",
};
const CANVAS_STYLE: React.CSSProperties = {
  position: "absolute",
  top: 0,
  left: 0,
  zIndex: DIFF_LAYER.canvas,
  pointerEvents: "none",
};
const AFFORDANCE_STYLE: ViewStyle = {
  position: "absolute",
  zIndex: 5,
};

function emptyDiffDocumentModel(input: {
  layout: "unified" | "split";
  wrapLines: boolean;
  viewportWidth: number;
  lineHeight: number;
}): ReturnType<typeof buildDiffDocumentModel> {
  return {
    files: [],
    rows: [],
    height: 0,
    lineHeight: input.lineHeight,
    layout: input.layout,
    wrapLines: input.wrapLines,
    viewportWidth: input.viewportWidth,
    reviewGeometryKey: "",
  };
}

function createWebTextMeasurer(typography: DiffTypography): TextMeasurer {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return { measure: () => 0 };
  const measure = (text: string, weight: "regular" | "semibold" = "regular") => {
    context.font = `${weight === "semibold" ? 600 : 400} ${typography.size}px ${typography.family}`;
    return context.measureText(text).width;
  };
  // Canvas exposes no glyph coverage, so `requiresShaping` alone decides which
  // runs a shaper has to see -- there is no `glyphIds` to fall back on.
  const additive = createAdditiveAdvances(measure);
  return {
    measure,
    measureAdvances: createMeasuredAdvances(measure),
    measureWidth: createChunkedWidthMeasurer((graphemes) => {
      const text = graphemes.join("");
      return requiresShaping(text) ? measure(text) : (additive(graphemes).at(-1) ?? 0);
    }),
  };
}
