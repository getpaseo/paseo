import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  ScrollView,
  StyleSheet,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type ViewStyle,
} from "react-native";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { withContentDrag } from "@/components/ui/content-drag";
import { InlineReviewThread, type InlineReviewActions } from "@/review";
import { useKeyboardShift } from "@/keyboard/shift";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { DocumentFileHeader } from "./document-file-header";
import { ImageDiffCard } from "../image-diff/image-diff-card";
import { shouldRenderImageDiff } from "../image-diff/file-type";
import { pinnedHeaderTop } from "./header-layout";
import { hitTestDiffBodyPoint } from "./native-hit-testing";
import { useNativeScroll } from "./use-native-scroll";
import { retainDiffViewport } from "./viewport";
import { HorizontalScroll } from "./horizontal-scroll.native";
import {
  horizontalOffsetForPath,
  retainHorizontalOffsetsForPaths,
  type DiffHorizontalOffsets,
} from "./horizontal-offsets";
import { buildDiffDocumentModel, retainReusableModels } from "./model";
import { createNativePaints, type NativeDiffStyle } from "./paint.native";
import {
  createNativeCodeText,
  createNativeHeaderTextLayout,
  createNativeTextMeasurer,
} from "./text.native";
import { useDiffFocusRequest } from "./use-focus-request";
import type {
  DiffDocumentModel,
  DiffFileSection,
  DiffRow,
  DiffSurfaceProps,
  DiffTypography,
  TextMeasurer,
} from "./types";
import {
  EMPTY_PAINT_WINDOW,
  openPaintWindow,
  showsViewport,
  type PaintWindow,
} from "./viewport-canvas/paint-window";
import { materializationWindowFor, paintedRegion } from "./viewport-canvas/painted-region";
import { useAdvancingPaintWindow } from "./viewport-canvas/use-advancing-paint-window";
import { ViewportCanvas } from "./viewport-canvas/viewport-canvas.native";

type DiffScrollProps = Omit<ComponentProps<typeof Animated.ScrollView>, "scrollEnabled" | "ref"> & {
  scrollEnabled?: boolean;
};

const DiffScrollView = withContentDrag<DiffScrollProps, ScrollView>(
  Animated.ScrollView as ComponentType<DiffScrollProps & { ref?: Ref<ScrollView> }>,
);
const SYSTEM_MONO = "monospace";

export function DiffSurface(props: DiffSurfaceProps) {
  const { t } = useTranslation();
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [advancedWindow, setAdvancedWindow] = useState(EMPTY_PAINT_WINDOW);
  const scrollRef = useRef<ScrollView>(null);
  const reusableModelRef = useRef<{
    dependencies: readonly unknown[];
    models: ReturnType<typeof buildDiffDocumentModel>[];
  } | null>(null);
  const externalScrollStateRef = props.scrollStateRef;
  const {
    scrollTop,
    drawnTop,
    readDrawnTop,
    captureAnchor,
    offsetFor,
    layOut,
    scrollTo,
    onScroll,
    onContentSizeChange,
  } = useNativeScroll({ scrollRef, scrollStateRef: externalScrollStateRef });
  const syncHorizontalOffsets = useCallback(
    (nextOffsets: DiffHorizontalOffsets) => {
      if (externalScrollStateRef) externalScrollStateRef.current.horizontalOffsets = nextOffsets;
    },
    [externalScrollStateRef],
  );
  const { shift: keyboardShift } = useKeyboardShift();
  const keyboardSpacerStyle = useAnimatedStyle(
    () => ({ height: keyboardShift.value }),
    [keyboardShift],
  );
  const horizontalOffsets = useSharedValue<DiffHorizontalOffsets>(
    externalScrollStateRef?.current.horizontalOffsets ?? {},
  );
  useAnimatedReaction(
    () => horizontalOffsets.value,
    (next, previous) => {
      if (next !== previous) {
        scheduleOnRN(syncHorizontalOffsets, next);
      }
    },
    [syncHorizontalOffsets],
  );
  const family = props.displayPreferences.monoFontFamily.trim() || SYSTEM_MONO;
  const typography = useMemo<DiffTypography>(
    () => ({
      family,
      size: props.displayPreferences.codeFontSize,
      lineHeight: Math.round(props.displayPreferences.codeFontSize * 1.5),
    }),
    [family, props.displayPreferences.codeFontSize],
  );
  const measurement = useMemo<TextMeasurer>(
    () => createNativeTextMeasurer({ configuredFamily: family, fontSize: typography.size }),
    [family, typography.size],
  );
  const reviewActions = props.mode.kind === "working" ? props.mode.reviewActions : undefined;
  const { model, paintWindow } = useMemo(() => {
    const dependencies = [
      props.displayPreferences.layout,
      props.displayPreferences.wrapLines,
      viewport.width,
      typography,
      measurement,
      props.palette,
      t,
    ] as const;
    const previous = reusableModelRef.current;
    const canReuse = previous?.dependencies.every(
      (dependency, index) => dependency === dependencies[index],
    );
    const reuseFrom = canReuse ? previous?.models : undefined;
    const materializationAnchor = captureAnchor();
    const build = (window: PaintWindow, models: DiffDocumentModel[] | undefined) =>
      buildDiffDocumentModel({
        files: viewport.width > 0 ? props.files : [],
        collapsedFilePaths: props.collapsedFilePaths,
        layout: props.displayPreferences.layout,
        wrapLines: props.displayPreferences.wrapLines,
        viewportWidth: viewport.width,
        typography,
        measureText: measurement,
        palette: props.palette,
        reviewActions,
        labels: {
          binary: t("workspace.git.diff.binaryFile"),
          tooLarge: t("workspace.git.diff.tooLarge"),
        },
        materializationWindow: materializationWindowFor(window),
        materializationAnchor,
        reuseFrom: models,
      });
    let window = advancedWindow;
    let next = build(window, reuseFrom);
    const view = {
      top: offsetFor(next),
      viewportHeight: viewport.height,
      documentHeight: next.height,
    };
    // Opening a diff, or collapsing a long file, lands outside what was readied.
    if (!showsViewport(window, view)) {
      window = openPaintWindow(view);
      next = build(window, [...(reuseFrom ?? []), next]);
    }
    reusableModelRef.current = {
      dependencies,
      models: retainReusableModels(reuseFrom, next),
    };
    return { model: next, paintWindow: window };
  }, [
    measurement,
    advancedWindow,
    captureAnchor,
    offsetFor,
    props.collapsedFilePaths,
    props.displayPreferences.layout,
    props.displayPreferences.wrapLines,
    props.files,
    props.palette,
    reviewActions,
    t,
    typography,
    viewport.width,
    viewport.height,
  ]);
  useAdvancingPaintWindow({
    window: paintWindow,
    onAdvance: setAdvancedWindow,
    drawnTop,
    readDrawnTop,
    viewportHeight: viewport.height,
    documentHeight: model.height,
  });
  const codeText = useMemo(
    () =>
      createNativeCodeText({
        configuredFamily: family,
        fontSize: typography.size,
        lineHeight: typography.lineHeight,
        palette: props.palette,
      }),
    [family, props.palette, typography.lineHeight, typography.size],
  );
  useEffect(() => () => codeText.dispose(), [codeText]);
  const canvasStyle = useMemo<NativeDiffStyle>(
    () => ({
      viewportWidth: viewport.width,
      lineHeight: typography.lineHeight,
      paints: createNativePaints(props.palette),
      codeText,
      headerText: createNativeHeaderTextLayout({
        configuredFamily: props.headerTypography.family,
        fontSize: props.headerTypography.size,
        statFontSize: props.headerTypography.statSize,
        palette: props.palette,
      }),
    }),
    [codeText, props.headerTypography, props.palette, typography.lineHeight, viewport.width],
  );
  const activePath = useSharedValue<string | null>(null);
  const region = useMemo(() => paintedRegion(model, paintWindow), [model, paintWindow]);

  const layout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setViewport((current) => retainDiffViewport(current, { width, height }));
  }, []);
  const contentInsetBottom = props.contentInsetBottom ?? 0;
  useLayoutEffect(() => {
    layOut({ model, viewportHeight: viewport.height, contentInsetBottom });
  }, [contentInsetBottom, layOut, model, viewport.height]);
  useLayoutEffect(() => {
    const retained = retainHorizontalOffsetsForPaths(
      horizontalOffsets.value,
      props.files.map((file) => file.path),
    );
    horizontalOffsets.value = retained;
    syncHorizontalOffsets(retained);
  }, [horizontalOffsets, props.files, syncHorizontalOffsets]);

  const scrollToFile = useCallback(
    (file: DiffFileSection) => {
      scrollTo(file.top);
      return true;
    },
    [scrollTo],
  );
  useDiffFocusRequest({
    mode: props.mode,
    files: model.files,
    collapsedFilePaths: props.collapsedFilePaths,
    onToggleFile: props.onToggleFile,
    scrollToFile,
  });
  const contentStyle = useMemo(
    () => ({
      minHeight: Math.max(model.height, viewport.height) + contentInsetBottom,
      backgroundColor: "transparent",
    }),
    [contentInsetBottom, model.height, viewport.height],
  );
  return (
    <View style={[styles.root, { backgroundColor: props.palette.surface }]} onLayout={layout}>
      <ViewportCanvas
        region={region}
        style={canvasStyle}
        viewportHeight={viewport.height}
        drawnTop={drawnTop}
        horizontalOffsets={horizontalOffsets}
        activePath={activePath}
      />
      <DiffScrollView
        ref={scrollRef}
        style={[StyleSheet.absoluteFill, styles.scroll]}
        contentContainerStyle={contentStyle}
        onScroll={onScroll}
        onContentSizeChange={onContentSizeChange}
        scrollEventThrottle={16}
        // The overscroll stretch would pull review threads away from the lines on the canvas.
        overScrollMode="never"
        showsVerticalScrollIndicator
        testID="git-diff-scroll"
      >
        {region.files.map((file) => (
          <FileHeaderTarget
            key={`${file.path}:header`}
            file={file}
            viewportWidth={model.viewportWidth}
            scrollTop={scrollTop}
            activePath={activePath}
            selectedPath={props.selectedPath}
            mode={props.mode}
            onToggleFile={props.onToggleFile}
            onSelectPath={props.onSelectPath}
          />
        ))}
        {region.files.map((file) => (
          <NativeFileBody
            key={`${file.path}:body`}
            file={file}
            model={model}
            mode={props.mode}
            horizontalOffsets={horizontalOffsets}
          />
        ))}
        <NativeReviewThreads model={model} mode={props.mode} scrollTop={scrollTop} />
        <Animated.View pointerEvents="none" style={keyboardSpacerStyle} />
      </DiffScrollView>
    </View>
  );
}

/** Takes presses for a header painted on the canvas, and follows it while it is pinned. */
function FileHeaderTarget({
  file,
  viewportWidth,
  scrollTop,
  activePath,
  selectedPath,
  mode,
  onToggleFile,
  onSelectPath,
}: {
  file: DiffFileSection;
  viewportWidth: number;
  scrollTop: SharedValue<number>;
  activePath: SharedValue<string | null>;
  selectedPath: DiffSurfaceProps["selectedPath"];
  mode: DiffSurfaceProps["mode"];
  onToggleFile: DiffSurfaceProps["onToggleFile"];
  onSelectPath: DiffSurfaceProps["onSelectPath"];
}) {
  const { path, top, bottom, headerHeight } = file;
  const setActive = useCallback(
    (active: boolean) => {
      activePath.modify((current) => {
        "worklet";
        if (active) return path;
        return current === path ? null : current;
      }, false);
    },
    [activePath, path],
  );
  useEffect(() => () => setActive(false), [setActive]);
  const pinnedStyle = useAnimatedStyle(() => {
    const offset = scrollTop.value;
    const isPinned = top <= offset && offset < bottom;
    return {
      // Keep the active pinned target above review threads (6) and incoming inline headers (5).
      zIndex: isPinned ? 7 : 5,
      transform: [{ translateY: pinnedHeaderTop({ top, bottom, headerHeight }, offset) - top }],
    };
  }, [bottom, headerHeight, top, scrollTop]);
  const style = useMemo<ViewStyle>(
    () => ({
      position: "absolute",
      top,
      left: 0,
      width: viewportWidth,
      height: headerHeight,
      zIndex: 5,
    }),
    [headerHeight, top, viewportWidth],
  );
  return (
    <Animated.View style={[style, pinnedStyle]}>
      <DocumentFileHeader
        file={file}
        selectedPath={selectedPath}
        mode={mode}
        onToggleFile={onToggleFile}
        onSelectPath={onSelectPath}
        canvasRendered
        onActiveChange={setActive}
      />
    </Animated.View>
  );
}

function NativeFileBody({
  file,
  model,
  mode,
  horizontalOffsets,
}: {
  file: DiffFileSection;
  model: DiffDocumentModel;
  mode: DiffSurfaceProps["mode"];
  horizontalOffsets: SharedValue<DiffHorizontalOffsets>;
}) {
  const touchRef = useRef<{ x: number; y: number; startedAt: number; moved: boolean } | null>(null);
  const reviewActions = mode.kind === "working" ? mode.reviewActions : undefined;
  const touchStart = useCallback((event: GestureResponderEvent) => {
    touchRef.current = {
      x: event.nativeEvent.pageX,
      y: event.nativeEvent.pageY,
      startedAt: Date.now(),
      moved: false,
    };
  }, []);
  const touchMove = useCallback((event: GestureResponderEvent) => {
    const touch = touchRef.current;
    if (
      touch &&
      Math.hypot(event.nativeEvent.pageX - touch.x, event.nativeEvent.pageY - touch.y) > 10
    ) {
      touch.moved = true;
    }
  }, []);
  const touchEnd = useCallback(
    (event: GestureResponderEvent) => {
      const touch = touchRef.current;
      touchRef.current = null;
      if (!touch || touch.moved || Date.now() - touch.startedAt > 500 || !reviewActions) return;
      const hit = hitTestDiffBodyPoint({
        model,
        file,
        locationX: event.nativeEvent.locationX,
        locationY: event.nativeEvent.locationY,
        horizontalOffset: horizontalOffsetForPath(horizontalOffsets.value, file.path),
      });
      if (hit?.kind === "cell" && hit.target) reviewActions.onStartComment(hit.target);
    },
    [file, horizontalOffsets, model, reviewActions],
  );

  const modeServerId =
    mode.kind === "working" ? (mode.workspaceFileDragScope?.serverId ?? "") : (mode.serverId ?? "");
  const client = useHostRuntimeClient(modeServerId);
  const isImage = shouldRenderImageDiff(file.file);

  if (isImage && !file.isCollapsed) {
    return (
      <View
        testID={`diff-file-${file.fileIndex}-body`}
        style={inlineUnistylesStyle<ViewStyle>({
          position: "absolute",
          top: file.bodyTop,
          left: 0,
          right: 0,
          height: file.bodyHeight,
          zIndex: 4,
        })}
      >
        <ImageDiffCard
          file={file.file}
          serverId={modeServerId}
          cwd={mode.cwd ?? ""}
          fileRoot={mode.kind === "working" ? mode.fileRoot : undefined}
          baseRef={mode.baseRef ?? "HEAD"}
          targetRef={mode.targetRef}
          refreshKey={mode.kind === "working" ? mode.diffRefreshKey : undefined}
          client={client}
        />
      </View>
    );
  }

  return (
    <View
      testID={`diff-file-${file.fileIndex}-body`}
      style={inlineUnistylesStyle<ViewStyle>({
        position: "absolute",
        top: file.bodyTop,
        left: 0,
        right: 0,
        height: file.bodyHeight,
        zIndex: 2,
      })}
      onTouchStart={touchStart}
      onTouchMove={touchMove}
      onTouchEnd={touchEnd}
    >
      {!file.isCollapsed && !model.wrapLines ? (
        <HorizontalScroll file={file} offsets={horizontalOffsets} />
      ) : null}
    </View>
  );
}

function NativeReviewThreads({
  model,
  mode,
  scrollTop,
}: {
  model: DiffDocumentModel;
  mode: DiffSurfaceProps["mode"];
  scrollTop: SharedValue<number>;
}) {
  if (mode.kind !== "working" || !mode.reviewActions) return null;
  const reviewActions = mode.reviewActions;
  return model.files.map((file) => {
    const threads = model.rows
      .slice(file.rowStart, file.rowEnd)
      .flatMap((row) => reviewThreadsInRow({ row, file, model, reviewActions }));
    if (threads.length === 0) return null;
    return (
      <BelowPinnedHeader key={file.path} file={file} scrollTop={scrollTop}>
        {threads}
      </BelowPinnedHeader>
    );
  });
}

function reviewThreadsInRow({
  row,
  file,
  model,
  reviewActions,
}: {
  row: DiffRow;
  file: DiffFileSection;
  model: DiffDocumentModel;
  reviewActions: InlineReviewActions;
}) {
  if (row.kind !== "line" || row.reviewHeight === 0) return [];
  const columnWidth = model.viewportWidth / row.cells.length;
  return row.cells.flatMap((cell, index) => {
    if (!cell?.reviewTarget) return [];
    const comments = reviewActions.commentsByTarget.get(cell.reviewTarget.key) ?? [];
    const editor = reviewActions.editor;
    const hasEditor =
      editor?.target.filePath === cell.reviewTarget.filePath &&
      editor.target.side === cell.reviewTarget.side &&
      editor.target.lineNumber === cell.reviewTarget.lineNumber;
    if (comments.length === 0 && !hasEditor) return [];
    return [
      <View
        key={cell.reviewTarget.key}
        style={inlineUnistylesStyle<ViewStyle>({
          position: "absolute",
          top: row.top + row.height - row.reviewHeight - file.bodyTop,
          left: index * columnWidth,
          width: columnWidth,
          height: row.reviewHeight,
        })}
      >
        <InlineReviewThread
          reviewTarget={cell.reviewTarget}
          reviewActions={reviewActions}
          height={row.reviewHeight}
          viewportWidth={columnWidth}
          pinToViewport={!model.wrapLines}
        />
      </View>,
    ];
  });
}

/**
 * Clips native content of a file's body where its pinned header begins. The header is painted on
 * the canvas behind, so it cannot cover the content itself.
 */
function BelowPinnedHeader({
  file,
  scrollTop,
  children,
}: {
  file: DiffFileSection;
  scrollTop: SharedValue<number>;
  children: ReactNode;
}) {
  const { top, bottom, headerHeight, bodyTop, bodyHeight } = file;
  const covered = useDerivedValue(
    () => pinnedHeaderTop({ top, bottom, headerHeight }, scrollTop.value) - top,
    [bottom, headerHeight, scrollTop, top],
  );
  const clipStyle = useAnimatedStyle(
    () => ({ transform: [{ translateY: covered.value }] }),
    [covered],
  );
  const contentStyle = useAnimatedStyle(
    () => ({ transform: [{ translateY: -covered.value }] }),
    [covered],
  );
  const style = useMemo<ViewStyle>(
    () => ({
      position: "absolute",
      top: bodyTop,
      left: 0,
      right: 0,
      height: bodyHeight,
      overflow: "hidden",
      zIndex: 6,
    }),
    [bodyHeight, bodyTop],
  );
  return (
    <Animated.View pointerEvents="box-none" style={[style, clipStyle]}>
      <Animated.View pointerEvents="box-none" style={[StyleSheet.absoluteFill, contentStyle]}>
        {children}
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, position: "relative", overflow: "hidden" },
  scroll: { backgroundColor: "transparent" },
});
