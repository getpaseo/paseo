// @vitest-environment jsdom
import React, { act } from "react";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { AttachmentLightbox } from "@/components/attachment-lightbox";

const {
  theme,
  viewHandlersByTestId,
  pressableOnPressByTestId,
  imagePropsByTestId,
  modalPropsRef,
  getSizeMock,
} = vi.hoisted(() => {
  const hoistedTheme = {
    spacing: { 1: 4, 2: 8, 3: 12, 4: 16 },
    iconSize: { sm: 14, md: 18, lg: 22 },
    borderWidth: { 1: 1 },
    opacity: { 50: 0.5 },
    borderRadius: { full: 999, md: 6, lg: 8 },
    fontSize: { xs: 11, sm: 13, base: 15 },
    fontWeight: { normal: "400" },
    colors: {
      surface1: "#111",
      surface2: "#222",
      foreground: "#fff",
      foregroundMuted: "#aaa",
      border: "#555",
      borderAccent: "#444",
      interactionHighlight: "#333",
    },
  };
  return {
    theme: hoistedTheme,
    viewHandlersByTestId: new Map<string, Record<string, unknown>>(),
    pressableOnPressByTestId: new Map<string, () => void>(),
    imagePropsByTestId: new Map<string, Record<string, unknown>>(),
    modalPropsRef: { current: null as Record<string, unknown> | null },
    getSizeMock: vi.fn(),
  };
});

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) => (typeof factory === "function" ? factory(theme) : factory),
  },
  withUnistyles: (Component: React.ComponentType<Record<string, unknown>>) => Component,
}));

vi.mock("@/constants/platform", () => ({
  isWeb: false,
  isNative: true,
}));

vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useIsCompactFormFactor: () => false,
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        "message.attachments.closeImage": "Close image",
        "message.attachments.dismissImage": "Dismiss image",
        "message.attachments.imageLoadFailed": "Couldn't load image",
        "composer.attachments.openImage": "Open image",
        "message.diagram.zoomIn": "Zoom in",
        "message.diagram.zoomOut": "Zoom out",
        "message.diagram.resetZoom": "Reset zoom",
      })[key] ?? key,
  }),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@/window-layout", () => ({
  WindowSafeArea: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock("@/attachments/use-attachment-preview-url", () => ({
  useAttachmentPreviewUrl: () => ({ status: "loading" }),
}));

vi.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "gesture-handler-root" }, children),
}));

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  const ReactActual = await import("react");
  const View = ReactActual.forwardRef(function MockView(
    props: Record<string, unknown>,
    _ref: unknown,
  ) {
    if (typeof props.testID === "string") {
      viewHandlersByTestId.set(props.testID, props);
    }
    return ReactActual.createElement(
      "div",
      { "data-testid": props.testID },
      props.children as React.ReactNode,
    );
  });
  const Pressable = (props: Record<string, unknown>) => {
    const key = (props.testID as string | undefined) ?? (props.accessibilityLabel as string);
    if (key && typeof props.onPress === "function") {
      pressableOnPressByTestId.set(key, props.onPress as () => void);
    }
    const content =
      typeof props.children === "function"
        ? (props.children as (state: { hovered: boolean; pressed: boolean }) => React.ReactNode)({
            hovered: false,
            pressed: false,
          })
        : (props.children as React.ReactNode);
    return ReactActual.createElement(
      "button",
      {
        "data-testid": props.testID,
        "aria-label": props.accessibilityLabel,
        disabled: Boolean(props.disabled),
        onClick: props.disabled ? undefined : (props.onPress as () => void),
        type: "button",
      },
      content,
    );
  };
  const Text = (props: Record<string, unknown>) =>
    ReactActual.createElement(
      "span",
      { "data-testid": props.testID },
      props.children as React.ReactNode,
    );
  const Modal = (props: Record<string, unknown>) => {
    modalPropsRef.current = props;
    return props.visible === false
      ? null
      : ReactActual.createElement(
          "div",
          { "data-testid": "lightbox-modal" },
          props.children as React.ReactNode,
        );
  };
  const Image = Object.assign(
    ReactActual.forwardRef(function MockImage(props: Record<string, unknown>, _ref: unknown) {
      if (typeof props.testID === "string") {
        imagePropsByTestId.set(props.testID, props);
      }
      return ReactActual.createElement("img", {
        "data-testid": props.testID,
        src: (props.source as { uri?: string } | undefined)?.uri,
      });
    }),
    {
      getSize: getSizeMock,
      prefetch: vi.fn().mockResolvedValue(true),
    },
  );
  return {
    ...actual,
    Platform: { OS: "macos", select: (obj: Record<string, unknown>) => obj.macos ?? obj.default },
    useWindowDimensions: () => ({ width: 1200, height: 800 }),
    View,
    Pressable,
    Text,
    Modal,
    Image,
  };
});

// Route expo-image, image-size, and ZoomableViewport to their GPUI adapter and seam implementations.
vi.mock("expo-image", async () => await import("../../../gpui/adapters/expo-image.js"));
vi.mock("./image-size", async () => {
  const { Image } = await import("expo-image");
  return {
    async measureImage(uri: string) {
      const { width, height } = await Image.loadAsync(uri);
      if (width > 0 && height > 0) return { width, height };
      throw new Error("Image has no size");
    },
  };
});
vi.mock("./index", async () => await import("./index.gpui"));

import { ZoomableViewport } from "./index.gpui";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  viewHandlersByTestId.clear();
  pressableOnPressByTestId.clear();
  imagePropsByTestId.clear();
  modalPropsRef.current = null;
  getSizeMock.mockImplementation((_uri: string, success: (w: number, h: number) => void) => {
    success(1600, 1000);
  });
});

afterEach(() => {
  cleanup();
  getSizeMock.mockReset();
  vi.unstubAllGlobals();
});

function layoutViewport(testID: string, width: number, height: number) {
  const rootProps = viewHandlersByTestId.get(testID);
  expect(rootProps?.onLayout).toBeTypeOf("function");
  act(() => {
    (rootProps!.onLayout as (event: unknown) => void)({
      nativeEvent: { layout: { width, height } },
    });
  });
}

const CONTENT_SIZE = { width: 1600, height: 1000 };
const FIT_PADDING = { padding: 100 };
const LIGHTBOX_URI_SOURCE = { type: "uri", uri: "file:///tmp/chat-photo.png" } as const;

describe("GPUI ZoomableViewport seam", () => {
  it("supports wheel zoom, pointer drag panning, cursor updates, double-click reset, and outside click dismiss", () => {
    const onOutside = vi.fn();
    render(
      <ZoomableViewport
        contentSize={CONTENT_SIZE}
        fit={FIT_PADDING}
        onPressOutsideContent={onOutside}
        testID="vp"
        wheelActivation="always"
      >
        <div data-testid="vp-child" />
      </ZoomableViewport>,
    );

    layoutViewport("vp", 800, 600);
    const getCanvas = () => viewHandlersByTestId.get("vp-canvas")!;
    const flatCanvasStyle = () => {
      const style = getCanvas().style;
      return Object.assign({}, ...(Array.isArray(style) ? style : [style]));
    };

    // Fitted 600x375 centered at (400, 300) => x: 100..700, y: 112.5..487.5.
    expect(flatCanvasStyle().cursor).toBe("default");

    // Click inside the image does not dismiss.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
    });
    expect(onOutside).not.toHaveBeenCalled();

    // Click outside the image dismisses.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 20, pageY: 20, offsetX: 20, offsetY: 20 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 20, pageY: 20, offsetX: 20, offsetY: 20 },
      });
    });
    expect(onOutside).toHaveBeenCalledTimes(1);

    // Wheel zooms in twice until content overflows viewport -> cursor becomes grab.
    const preventDefault = vi.fn();
    for (let i = 0; i < 2; i += 1) {
      act(() => {
        (getCanvas().onWheel as (e: unknown) => void)({
          preventDefault,
          nativeEvent: { deltaY: -100, deltaMode: 0, offsetX: 400, offsetY: 300 },
        });
      });
    }
    expect(preventDefault).toHaveBeenCalledTimes(2);
    expect(flatCanvasStyle().cursor).toBe("grab");

    // Pointer drag switches cursor to grabbing and does not trigger outside-click dismiss.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
    });
    expect(flatCanvasStyle().cursor).toBe("grabbing");
    act(() => {
      (getCanvas().onPointerMove as (e: unknown) => void)({
        nativeEvent: { pageX: 440, pageY: 310, offsetX: 440, offsetY: 310 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 440, pageY: 310, offsetX: 440, offsetY: 310 },
      });
    });
    expect(flatCanvasStyle().cursor).toBe("grab");
    expect(onOutside).toHaveBeenCalledTimes(1);

    // Double-click inside resets zoom back to default cursor.
    act(() => {
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
      (getCanvas().onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 400, pageY: 300, offsetX: 400, offsetY: 300 },
      });
    });
    expect(flatCanvasStyle().cursor).toBe("default");
  });
});

describe("AttachmentLightbox on GPUI (expo-image adapter + GPUI ZoomableViewport)", () => {
  it("opens without expo-image error, renders fitted image, and closes via close button, backdrop click, or Escape (onRequestClose)", async () => {
    const onClose = vi.fn();
    render(
      <CoreRegistriesProvider>
        <AttachmentLightbox source={LIGHTBOX_URI_SOURCE} onClose={onClose} />
      </CoreRegistriesProvider>,
    );

    await waitFor(() => {
      expect(viewHandlersByTestId.has("attachment-lightbox-canvas")).toBe(true);
    });

    layoutViewport("attachment-lightbox", 1200, 800);

    const imgProps = imagePropsByTestId.get("attachment-lightbox-image");
    expect(imgProps).toBeDefined();
    expect(imgProps?.source).toEqual({ uri: "file:///tmp/chat-photo.png" });
    expect(imgProps?.resizeMode).toBe("contain");

    // Simulate native image load completing so opacity transitions to visible.
    act(() => {
      (imgProps!.onLoad as (e: unknown) => void)({
        nativeEvent: { source: { uri: "file:///tmp/chat-photo.png", width: 1600, height: 1000 } },
      });
    });

    // Close button in toolbar works.
    const closeBtn = pressableOnPressByTestId.get("attachment-lightbox-close");
    expect(closeBtn).toBeTypeOf("function");
    act(() => closeBtn!());
    expect(onClose).toHaveBeenCalledTimes(1);

    // Click outside image canvas closes lightbox.
    const canvas = viewHandlersByTestId.get("attachment-lightbox-canvas")!;
    act(() => {
      (canvas.onPointerDown as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 5, pageY: 5, offsetX: 5, offsetY: 5 },
      });
      (canvas.onPointerUp as (e: unknown) => void)({
        nativeEvent: { button: 0, pageX: 5, pageY: 5, offsetX: 5, offsetY: 5 },
      });
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    // Escape key via Modal onRequestClose closes lightbox.
    expect(modalPropsRef.current?.onRequestClose).toBeTypeOf("function");
    act(() => {
      (modalPropsRef.current!.onRequestClose as () => void)();
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
