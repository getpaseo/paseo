import { useCallback, useEffect, useMemo, useState } from "react";
import { Image } from "expo-image";
import { Platform, View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { ImageContextMenu, supportsImageContextMenu } from "@/components/image-context-menu";
import type { Rect } from "@/components/ui/menu";
import type { ViewportFitOptions, ViewportSize } from "./geometry";
import { measureImage } from "./image-size";
import { ZoomableViewport } from "./index";
import type { ViewportContextMenuEvent, ZoomableViewportAction } from "./types";

// Expo Image draws SVG as well as raster images; React Native's Image cannot draw SVG on native.
const ViewportImage = withUnistyles(Image);

interface ZoomableImageProps {
  uri: string;
  accessibilityLabel?: string;
  actions?: ZoomableViewportAction[];
  contentSize?: ViewportSize;
  fit?: ViewportFitOptions;
  maxScale?: number;
  minScale?: number;
  onError?: () => void;
  onPressOutsideContent?: () => void;
  style?: StyleProp<ViewStyle>;
  suggestedFileName?: string | null;
  testID?: string;
  wheelActivation?: "always" | "modifier";
}

export function ZoomableImage({
  uri,
  accessibilityLabel,
  actions,
  contentSize,
  fit,
  maxScale,
  minScale = 1,
  onError,
  onPressOutsideContent,
  style,
  suggestedFileName,
  testID = "zoomable-image",
  wheelActivation = "always",
}: ZoomableImageProps) {
  const [loaded, setLoaded] = useState<{ uri: string; size: ViewportSize } | null>(null);
  const resolvedSize = contentSize ?? (loaded?.uri === uri ? loaded.size : null);
  const source = useMemo(() => ({ uri }), [uri]);
  const [paintedUri, setPaintedUri] = useState<string | null>(null);
  const [contextMenuAnchor, setContextMenuAnchor] = useState<Rect | null>(null);
  const handleLoad = useCallback(() => setPaintedUri(uri), [uri]);
  const handleContentContextMenu = useCallback(({ pageX, pageY }: ViewportContextMenuEvent) => {
    setContextMenuAnchor({ x: pageX, y: pageY, width: 0, height: 0 });
  }, []);
  const handleCloseContextMenu = useCallback(() => setContextMenuAnchor(null), []);

  useEffect(() => {
    setContextMenuAnchor(null);
  }, [uri]);

  useEffect(() => {
    if (contentSize) return;
    let active = true;
    void (async () => {
      try {
        const size = await measureImage(uri);
        if (active) setLoaded({ uri, size });
      } catch {
        if (active) onError?.();
      }
    })();
    return () => {
      active = false;
    };
  }, [contentSize, onError, uri]);

  // Paint nothing until the image can be fitted: an unfitted image fills the whole area for the
  // frames before the size arrives, then jumps to its fitted box. Then keep the viewport, toolbar
  // included, hidden until the image itself has loaded, so they appear together.
  if (!resolvedSize) {
    return <View style={[styles.root, style]} testID={testID} />;
  }

  return (
    <>
      <ZoomableViewport
        accessibilityLabel={accessibilityLabel}
        actions={actions}
        contentSize={resolvedSize}
        fit={fit}
        maxScale={maxScale}
        minScale={minScale}
        onContentContextMenu={supportsImageContextMenu ? handleContentContextMenu : undefined}
        onPressOutsideContent={onPressOutsideContent}
        style={[style, paintedUri !== uri && styles.loading]}
        testID={testID}
        wheelActivation={wheelActivation}
      >
        <ViewportImage
          // Expo Image leaves web draggable unset, so <img> starts a native browser drag that
          // cancels pointer panning; disabling it here keeps pointer events intact for context menus.
          draggable={false}
          // No transition, so the image appears together with its toolbar.
          transition={null}
          // The viewport already fits the image's aspect ratio. On Android, fill selects
          // Expo Image's bitmap size cap while preserving detail below that cap for zoom.
          contentFit={Platform.OS === "android" ? "fill" : "contain"}
          onError={onError}
          onLoad={handleLoad}
          source={source}
          style={styles.image}
          testID={`${testID}-image`}
        />
      </ZoomableViewport>
      {supportsImageContextMenu && contextMenuAnchor ? (
        <ImageContextMenu
          open
          anchorRect={contextMenuAnchor}
          uri={uri}
          suggestedFileName={suggestedFileName}
          onClose={handleCloseContextMenu}
          testID={`${testID}-context-menu`}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create(() => ({
  root: { flex: 1, minHeight: 0 },
  image: { width: "100%", height: "100%" },
  loading: { opacity: 0 },
}));
