import type { ReactNode } from "react";

function sharedValue<T>(value: T) {
  return {
    get: () => value,
    set: () => undefined,
    value,
  };
}

/**
 * Shared layout-faithful stand-in for `@gorhom/bottom-sheet` in browser tests.
 *
 * `vitest.config.ts` aliases `@gorhom/bottom-sheet` to a no-op stub whose `BottomSheetModal`
 * returns `null` and whose `containerHeight` is `0`. Suites that assert sheet content layout use
 * this factory with their desired container height instead of duplicating the stub contract.
 */
export async function createGorhomSheetPassthrough(containerHeight: number) {
  const ReactModule = await import("react");
  const { View: RNView, ScrollView: RNScrollView } = await import("react-native");
  const PassThrough = ({ children }: { children?: ReactNode }) => children;
  const ignore = () => undefined;
  const BottomSheetModal = ReactModule.forwardRef(({ children }: { children?: ReactNode }, ref) => {
    ReactModule.useImperativeHandle(ref, () => ({
      present: ignore,
      dismiss: ignore,
      snapToIndex: ignore,
      snapToPosition: ignore,
      expand: ignore,
      collapse: ignore,
      close: ignore,
      forceClose: ignore,
    }));
    return ReactModule.createElement(
      RNView,
      { style: { width: "100%", height: containerHeight } },
      children,
    );
  });
  const containerLayout = {
    height: containerHeight,
    offset: { top: 0, bottom: 0, left: 0, right: 0 },
  };
  const defaultModalInternal = {
    hostName: "bottom-sheet",
    containerLayoutState: sharedValue(containerLayout),
    mountSheet: ignore,
    unmountSheet: ignore,
    willUnmountSheet: ignore,
  };
  const ModalInternalContext = ReactModule.createContext(defaultModalInternal);
  const BottomSheetModalInternalProvider = ({
    value,
    children,
  }: {
    value: typeof defaultModalInternal;
    children?: ReactNode;
  }) => ReactModule.createElement(ModalInternalContext.Provider, { value }, children);
  return {
    default: BottomSheetModal,
    BottomSheetModal,
    BottomSheetModalProvider: PassThrough,
    BottomSheetModalInternalProvider,
    BottomSheetBackdrop: () => null,
    BottomSheetHandle: () => null,
    BottomSheetScrollView: RNScrollView,
    BottomSheetFlatList: RNScrollView,
    BottomSheetView: RNView,
    BottomSheetTextInput: () => null,
    KEYBOARD_STATUS: { SHOWN: "SHOWN", HIDDEN: "HIDDEN" },
    INITIAL_CONTAINER_LAYOUT: containerLayout,
    useBottomSheetModal: () => ({
      dismiss: () => false,
      dismissAll: ignore,
    }),
    useBottomSheet: () => ({
      close: ignore,
      dismiss: ignore,
      expand: ignore,
      collapse: ignore,
      snapToIndex: ignore,
      snapToPosition: ignore,
      forceClose: ignore,
    }),
    useBottomSheetGestureHandlers: () => ({
      handlePanGestureHandler: {
        handleOnStart: ignore,
        handleOnChange: ignore,
        handleOnEnd: ignore,
        handleOnFinalize: ignore,
      },
    }),
    useBottomSheetModalInternal: () => ReactModule.useContext(ModalInternalContext),
    useBottomSheetInternal: () => ({
      animatedDetentsState: sharedValue({ detents: [100] }),
      animatedKeyboardState: sharedValue({ heightWithinContainer: 0, status: "HIDDEN" }),
      animatedLayoutState: sharedValue({ containerHeight, handleHeight: 24 }),
      animatedPosition: sharedValue(100),
    }),
  };
}
