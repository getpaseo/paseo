import { useCallback, useMemo, useState } from "react";
import { Pressable, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import Code from "lucide-react-native/icons/code";
import Maximize2 from "lucide-react-native/icons/maximize-2";
import Workflow from "lucide-react-native/icons/workflow";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { HighlightedCodeBlock } from "@/components/highlighted-code-block";
import { ZoomableViewport } from "@/components/zoomable-viewport";
import {
  MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE,
  MARKDOWN_COPY_LANGUAGE_ATTRIBUTE,
} from "@/assistant-selection-copy/markup";
import type { Theme } from "@/styles/theme";
import type { MarkdownFenceRendererProps } from "./types";
import { MermaidFullscreenViewer } from "./fullscreen-viewer.web";
import { MermaidIframeRuntime, type MermaidRenderedMessage } from "./iframe-runtime.web";
import { useMermaidRenderModel } from "./use-render-model";
import {
  getDiagramBoxStyle,
  getDiagramFit,
  getDiagramFrameStyle,
  getDiagramPreviewHeight,
} from "./presentation";

interface MermaidFenceHostImplProps extends MarkdownFenceRendererProps {
  colorScheme?: "light" | "dark";
}

function MermaidFenceHostImpl({
  code,
  phase,
  inheritedStyles,
  textStyle,
  frame,
  colorScheme = "dark",
}: MermaidFenceHostImplProps) {
  const { t } = useTranslation();
  const { state, request, rendered, renderFailed } = useMermaidRenderModel({
    source: code,
    phase,
    colorScheme,
  });
  const [hasRuntimeContent, setHasRuntimeContent] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    setContainerWidth(event.nativeEvent.layout.width);
  }, []);
  const [showSource, setShowSource] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const showSourcePress = useCallback(() => setShowSource(true), []);
  const showDiagramPress = useCallback(() => setShowSource(false), []);
  const openFullscreen = useCallback(() => setIsFullscreen(true), []);
  const closeFullscreen = useCallback(() => setIsFullscreen(false), []);
  const handleRendered = useCallback(
    (message: MermaidRenderedMessage) => {
      setHasRuntimeContent(true);
      rendered({
        revision: message.revision,
        source: message.source,
        colorScheme: message.colorScheme,
        dimensions: { height: message.height, width: message.width },
      });
    },
    [rendered],
  );
  const visible = state.visible;
  const canShowDiagram = visible !== null && hasRuntimeContent;
  const diagramVisible = canShowDiagram && !showSource;
  const diagramFit = useMemo(() => getDiagramFit(textStyle, frame), [frame, textStyle]);
  const previewHeight = getDiagramPreviewHeight(visible?.height ?? 240, diagramFit);
  const actions = useMemo(
    () => [
      {
        icon: Code,
        label: t("message.diagram.viewSource"),
        onPress: showSourcePress,
      },
      {
        icon: Maximize2,
        label: t("message.diagram.fullscreen"),
        onPress: openFullscreen,
        testID: "mermaid-fullscreen",
      },
    ],
    [openFullscreen, showSourcePress, t],
  );
  const diagramStyle = useMemo(
    () => [
      getDiagramBoxStyle(textStyle),
      getDiagramFrameStyle(frame),
      containerStyle,
      { height: Math.min(previewHeight, MAX_PREVIEW_HEIGHT), minHeight: MIN_DIAGRAM_BOX_HEIGHT },
    ],
    [frame, previewHeight, textStyle],
  );
  const diagramSize = useMemo(
    () =>
      hasRuntimeContent && visible
        ? { width: visible.width, height: visible.height }
        : { width: Math.max(containerWidth, 1), height: MEASURING_HEIGHT },
    [containerWidth, hasRuntimeContent, visible],
  );
  const sourceVisible = !diagramVisible;
  // A visible diagram stands in for its fence, so copying the surrounding block takes
  // the source from here: the revision on screen, which lags `code` while a streamed
  // revision renders. The source view copies as its own code block.
  const diagramCopyAttributes =
    diagramVisible && visible
      ? {
          [MARKDOWN_COPY_FENCE_SOURCE_ATTRIBUTE]: visible.source,
          [MARKDOWN_COPY_LANGUAGE_ATTRIBUTE]: "mermaid",
        }
      : null;
  const viewportStyle = diagramVisible ? diagramStyle : measuringStyle;

  return (
    <View onLayout={handleLayout} style={hostStyle}>
      {sourceVisible ? (
        <View style={sourceContainerStyle}>
          <HighlightedCodeBlock
            code={code}
            language="mermaid"
            inheritedStyles={inheritedStyles}
            textStyle={textStyle}
          />
          {showSource && canShowDiagram ? (
            <Pressable
              accessibilityLabel={t("message.diagram.viewDiagram")}
              accessibilityRole="button"
              hitSlop={4}
              onPress={showDiagramPress}
              style={controlStyles.sourceButton}
            >
              {({ hovered }) => (
                <Workflow
                  size={14}
                  color={hovered ? controlStyles.iconHovered.color : controlStyles.icon.color}
                />
              )}
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <div inert={!diagramVisible} style={boundaryStyle} {...diagramCopyAttributes}>
        <ZoomableViewport
          accessibilityLabel={t("message.diagram.diagram")}
          actions={actions}
          contentSize={diagramSize}
          fit={diagramFit}
          style={viewportStyle}
          testID="mermaid-viewport"
          wheelActivation="modifier"
        >
          <MermaidIframeRuntime
            request={containerWidth > 0 ? request : null}
            onRendered={handleRendered}
            onRenderFailed={renderFailed}
          />
        </ZoomableViewport>
      </div>
      {isFullscreen && visible ? (
        <MermaidFullscreenViewer
          source={visible.source}
          colorScheme={visible.colorScheme}
          onClose={closeFullscreen}
        />
      ) : null}
    </View>
  );
}

// Gantt charts use the iframe width during rendering. Measure at the message column width.
const MEASURING_HEIGHT = 240;
/**
 * The toolbar overlays the top of the box (8px offset + 32px compact buttons) and the box clips
 * with `overflow: hidden`, so a shorter box leaves the buttons half-clipped and unclickable.
 */
const MIN_DIAGRAM_BOX_HEIGHT = 56;
const MAX_PREVIEW_HEIGHT = 480;
const hostStyle: ViewStyle = { position: "relative" };
const boundaryStyle: React.CSSProperties = { display: "contents" };
const sourceContainerStyle: ViewStyle = { position: "relative" };
/**
 * The viewport's own root is `flex: 1`, so as a flex item it has `flex-basis: 0%` and that basis
 * replaces the height below. In the markdown column there is no free space to grow into, so the
 * box collapses and the diagram is scaled down to fit a couple of pixels. Size it from the height.
 */
const containerStyle: ViewStyle = {
  flexBasis: "auto",
  flexGrow: 0,
  flexShrink: 0,
  overflow: "hidden",
  position: "relative",
};
const measuringStyle: ViewStyle = {
  position: "absolute",
  left: 0,
  right: 0,
  top: 0,
  height: 240,
  opacity: 0,
  pointerEvents: "none",
};
const controlStyles = StyleSheet.create((theme) => ({
  sourceButton: {
    position: "absolute",
    top: theme.spacing[2],
    right: theme.spacing[2],
    padding: theme.spacing[1],
  },
  icon: { color: theme.colors.foregroundMuted },
  iconHovered: { color: theme.colors.foreground },
}));
const mapColorScheme = (theme: Theme) => ({ colorScheme: theme.colorScheme });
const ThemedMermaidFenceHost = withUnistyles(MermaidFenceHostImpl);

export function MermaidFenceHost(props: MarkdownFenceRendererProps) {
  return <ThemedMermaidFenceHost {...props} uniProps={mapColorScheme} />;
}
