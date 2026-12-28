import { Canvas, Picture, type SkPicture } from "@shopify/react-native-skia";
import { memo, useEffect, useLayoutEffect, useMemo } from "react";
import { PixelRatio, StyleSheet } from "react-native";
import {
  useAnimatedReaction,
  useDerivedValue,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { scheduleOnUI } from "react-native-worklets";
import type { DiffHorizontalOffsets } from "../horizontal-offsets";
import {
  recordNativeChunk,
  recordNativeHeader,
  recordPicture,
  type NativeDiffStyle,
} from "../paint.native";
import type { DiffDocumentModel } from "../types";
import type { PaintWindow } from "./paint-window";
import { paintScene, type DiffScene } from "./scene";
import { createSceneRecorder } from "./scene-recorder";

const EMPTY_SCENE: DiffScene<SkPicture> = { width: 0, wrapLines: false, files: [] };

/**
 * Paints the visible part of a diff on one canvas that stays put while the diff scrolls. Pictures
 * of the window around the viewport are recorded on the React Native thread. Each scrolled frame
 * only places them, on the UI thread, so no frame waits for React.
 */
export const ViewportCanvas = memo(function ViewportCanvas({
  model,
  window,
  style,
  viewportHeight,
  drawnTop,
  horizontalOffsets,
  activePath,
}: {
  model: DiffDocumentModel;
  window: PaintWindow;
  style: NativeDiffStyle;
  viewportHeight: number;
  drawnTop: SharedValue<number>;
  horizontalOffsets: SharedValue<DiffHorizontalOffsets>;
  activePath: SharedValue<string | null>;
}) {
  const recorder = useMemo(
    () =>
      createSceneRecorder<SkPicture, NativeDiffStyle>({
        recordHeader: recordNativeHeader,
        recordChunk: recordNativeChunk,
      }),
    [],
  );
  const scene = useSharedValue(EMPTY_SCENE);
  const { headerSurface, headerActiveSurface } = style.paints;
  const pixelRatio = PixelRatio.get();

  const frame = useDerivedValue(
    () =>
      recordPicture(scene.value.width, viewportHeight, (canvas) => {
        paintScene(canvas, scene.value, {
          top: drawnTop.value,
          height: viewportHeight,
          pixelRatio,
          horizontalOffsets: horizontalOffsets.value,
          activePath: activePath.value,
          headerPaint: headerSurface,
          activeHeaderPaint: headerActiveSurface,
        });
      }),
    [
      activePath,
      drawnTop,
      headerActiveSurface,
      headerSurface,
      horizontalOffsets,
      pixelRatio,
      scene,
      viewportHeight,
    ],
  );
  // A frame holds on to every picture in it, so retired ones would outlive it until a collection.
  useAnimatedReaction(
    () => frame.value,
    (_, previous) => previous?.dispose(),
    [frame],
  );

  // In the layout phase, so the new scene and the scroll offset laid out with it share a frame.
  useLayoutEffect(() => {
    const { scene: next, retired } = recorder.record({ model, window, style });
    scheduleOnUI(() => {
      "worklet";
      scene.value = next;
      for (const picture of retired) picture.dispose();
    });
  }, [model, recorder, scene, style, window]);

  // Declared after the frame, so on unmount its updates have stopped before pictures go away.
  useEffect(
    () => () => {
      const retired = recorder.clear();
      scheduleOnUI(() => {
        "worklet";
        frame.value.dispose();
        for (const picture of retired) picture.dispose();
      });
    },
    [frame, recorder],
  );

  return (
    <Canvas pointerEvents="none" style={StyleSheet.absoluteFill} testID="git-diff-canvas">
      <Picture picture={frame} />
    </Canvas>
  );
});
