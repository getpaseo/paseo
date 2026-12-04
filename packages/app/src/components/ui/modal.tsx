import { useMemo } from "react";
import {
  Modal as NativeModal,
  Platform,
  useWindowDimensions,
  StyleSheet,
  type ModalProps as NativeModalProps,
} from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useDismissibleOverlay } from "@/components/ui/overlay-dismissal";
import { isNative } from "@/constants/platform";

// React Native defaults iPhone modals to portrait even when the app supports rotation.
const orientations: NonNullable<NativeModalProps["supportedOrientations"]> = [
  "portrait",
  "portrait-upside-down",
  "landscape-left",
  "landscape-right",
];

type ModalProps = Omit<NativeModalProps, "onRequestClose"> & {
  /** Back, Escape, and a composer taking focus all close the modal through this. */
  onRequestClose?: () => void;
};

function noClose() {}

export function Modal({ children, ...props }: ModalProps) {
  const { visible = true, onRequestClose, style } = props;
  useDismissibleOverlay(visible && onRequestClose !== undefined, onRequestClose ?? noClose);
  const windowFrame = useAndroidWindowFrame();
  const containerStyle = useMemo(() => [windowFrame, style], [windowFrame, style]);
  return (
    <NativeModal supportedOrientations={orientations} {...props} style={containerStyle}>
      {isNative ? (
        <GestureHandlerRootView style={styles.gestureRoot}>{children}</GestureHandlerRootView>
      ) : (
        children
      )}
    </NativeModal>
  );
}

// A native modal is a separate window above the app's gesture root. Its content gets its own, so
// gestures recognize there and gesture detectors (a horizontal ScrollView) can mount.
const styles = StyleSheet.create({ gestureRoot: { flex: 1 } });

/**
 * On Android, React Native lays out a modal's first frames at the screen size minus the status and
 * navigation bars, then grows it to the full window once the dialog reports its size. The app draws
 * edge-to-edge, so the dialog always covers the whole window: size the content to the window from
 * the first frame, or a full-screen backdrop stops short of the bottom and then snaps down.
 */
function useAndroidWindowFrame() {
  const { width, height } = useWindowDimensions();
  return useMemo(
    () => (Platform.OS === "android" ? { flex: 0, width, height } : null),
    [width, height],
  );
}
