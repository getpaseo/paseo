import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttachmentMetadata } from "@/attachments/types";
import type { AttachmentPreviewUrl } from "@/attachments/use-attachment-preview-url";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { useOverlayLayer } from "@/lib/overlay-root";
import { useOverlayRegistration } from "@/keyboard";
import { AttachmentLightbox, type ImageLightboxSource } from "./attachment-lightbox";

const { imageMetadata, useAttachmentPreviewUrlMock, platformState, backListeners } = vi.hoisted(
  () => {
    const hoistedImageMetadata: AttachmentMetadata = {
      id: "img-1",
      mimeType: "image/png",
      storageType: "web-indexeddb",
      storageKey: "img-1",
      fileName: "img-1.png",
      byteSize: 42,
      createdAt: 1,
    };

    return {
      imageMetadata: hoistedImageMetadata,
      useAttachmentPreviewUrlMock: vi.fn<
        (metadata: AttachmentMetadata | null) => AttachmentPreviewUrl
      >(() => ({ status: "ready", url: "blob:preview" })),
      platformState: { OS: "web" as "web" | "android" | "ios" },
      backListeners: [] as (() => boolean)[],
    };
  },
);
const attachmentSource: ImageLightboxSource = { type: "attachment", metadata: imageMetadata };
const assistantImageSource: ImageLightboxSource = {
  type: "uri",
  uri: "blob:assistant-image",
};
const namedUriSource: ImageLightboxSource = {
  type: "uri",
  uri: "file:///cache/hash.png",
  suggestedFileName: "shots/diagram.png",
};

vi.mock("react-native-unistyles", async () => {
  const { lightTheme } = await vi.importActual<typeof import("@/styles/theme")>("@/styles/theme");
  return {
    StyleSheet: {
      create: (factory: unknown) => (typeof factory === "function" ? factory(lightTheme) : factory),
    },
    useUnistyles: () => ({ theme: lightTheme }),
    withUnistyles: <T,>(Component: T) => Component,
  };
});

vi.mock("@/constants/platform", () => ({
  isWeb: true,
  isNative: false,
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({
    t: (key: string) =>
      ({
        "message.attachments.closeImage": "Close image",
        "message.attachments.dismissImage": "Dismiss image",
        "message.attachments.imageLoadFailed": "Couldn't load image",
      })[key] ?? key,
  }),
}));

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock("@/window-layout", () => ({
  WindowSafeArea: ({ children }: { children?: React.ReactNode }) => children,
}));

vi.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "gesture-handler-root" }, children),
}));

let lightboxChild: React.ReactNode = null;

vi.mock("@/components/zoomable-viewport/image", () => ({
  ZoomableImage: (props: Record<string, unknown>) =>
    React.createElement(
      "div",
      {
        "data-testid": `${String(props.testID)}-image`,
        "data-source": props.uri,
        "data-suggested-name": props.suggestedFileName ?? "",
        role: "img",
      },
      lightboxChild,
    ),
}));

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  const actualPlatform = actual.Platform as Record<string, unknown>;
  const Platform = {
    ...actualPlatform,
    get OS() {
      return platformState.OS;
    },
  };
  const Modal = ({ visible = true, children }: { visible?: boolean; children?: React.ReactNode }) =>
    visible ? React.createElement("div", { "data-testid": "lightbox-modal" }, children) : null;
  const BackHandler = {
    addEventListener: (eventName: string, handler: () => boolean) => {
      if (eventName === "hardwareBackPress") {
        backListeners.push(handler);
      }
      return {
        remove: () => {
          const index = backListeners.indexOf(handler);
          if (index !== -1) backListeners.splice(index, 1);
        },
      };
    },
  };
  return { ...actual, Modal, BackHandler, Platform };
});

vi.mock("@/attachments/use-attachment-preview-url", () => ({
  useAttachmentPreviewUrl: (metadata: AttachmentMetadata | null) =>
    useAttachmentPreviewUrlMock(metadata),
}));

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  platformState.OS = "web";
  backListeners.length = 0;
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  dom.window.requestAnimationFrame = vi.fn(() => 1);
  dom.window.cancelAnimationFrame = vi.fn();
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);
  vi.stubGlobal("navigator", dom.window.navigator);

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useAttachmentPreviewUrlMock.mockReturnValue({ status: "ready", url: "blob:preview" });
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container = null;
  lightboxChild = null;
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement) {
  act(() => {
    root?.render(<CoreRegistriesProvider>{element}</CoreRegistriesProvider>);
  });
}

function click(element: Element) {
  act(() => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
}

function pressAndroidBack(): boolean {
  for (let i = backListeners.length - 1; i >= 0; i -= 1) {
    if (backListeners[i]?.()) {
      return true;
    }
  }
  return false;
}

function queryByTestId(testID: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${testID}"]`);
}

describe("AttachmentLightbox", () => {
  it("renders nothing when the source is null", () => {
    render(<AttachmentLightbox source={null} onClose={vi.fn()} />);

    expect(queryByTestId("attachment-lightbox-backdrop")).toBeNull();
    expect(queryByTestId("attachment-lightbox-image")).toBeNull();
  });

  it("renders the image when metadata is provided", () => {
    render(<AttachmentLightbox source={attachmentSource} onClose={vi.fn()} />);

    const image = queryByTestId("attachment-lightbox-image");
    expect(image).not.toBeNull();
    expect(image?.getAttribute("data-source")).toBe("blob:preview");
  });

  it("renders a direct timeline image without resolving attachment storage", () => {
    render(<AttachmentLightbox source={assistantImageSource} onClose={vi.fn()} />);

    const image = queryByTestId("attachment-lightbox-image");
    expect(image?.getAttribute("data-source")).toBe("blob:assistant-image");
    expect(useAttachmentPreviewUrlMock).toHaveBeenLastCalledWith(null);
  });

  it("calls onClose when the backdrop is pressed", () => {
    const onClose = vi.fn();
    render(<AttachmentLightbox source={attachmentSource} onClose={onClose} />);

    const backdrop = queryByTestId("attachment-lightbox-backdrop");
    expect(backdrop).not.toBeNull();
    click(backdrop!);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("calls onClose when the close button is pressed", () => {
    const onClose = vi.fn();
    render(<AttachmentLightbox source={attachmentSource} onClose={onClose} />);

    const closeButton = document.querySelector(
      '[aria-label="Close image"][data-testid="attachment-lightbox-close"]',
    );
    expect(closeButton).not.toBeNull();
    click(closeButton!);

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows error text when the preview URL fails to resolve", () => {
    useAttachmentPreviewUrlMock.mockReturnValue({ status: "failed" });
    render(<AttachmentLightbox source={attachmentSource} onClose={vi.fn()} />);

    expect(queryByTestId("attachment-lightbox-image")).toBeNull();
    expect(document.body.textContent ?? "").toContain("Couldn't load image");
  });

  it("shows neither the image nor an error while the preview URL resolves", () => {
    useAttachmentPreviewUrlMock.mockReturnValue({ status: "loading" });
    render(<AttachmentLightbox source={attachmentSource} onClose={vi.fn()} />);

    expect(queryByTestId("attachment-lightbox-image")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("Couldn't load image");
  });

  it("closes on Escape key on web", () => {
    const onClose = vi.fn();
    render(<AttachmentLightbox source={attachmentSource} onClose={onClose} />);

    act(() => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("forwards original filenames for attachments and URI sources", () => {
    render(<AttachmentLightbox source={attachmentSource} onClose={vi.fn()} />);
    expect(queryByTestId("attachment-lightbox-image")?.getAttribute("data-suggested-name")).toBe(
      "img-1.png",
    );

    render(<AttachmentLightbox source={namedUriSource} onClose={vi.fn()} />);
    expect(queryByTestId("attachment-lightbox-image")?.getAttribute("data-suggested-name")).toBe(
      "shots/diagram.png",
    );
  });

  it("gives a nested floating menu a higher Escape layer than the lightbox", () => {
    const closeLightbox = vi.fn();
    const closeMenu = vi.fn();

    function FakeFloatingMenu() {
      const floatingLayer = useOverlayLayer("floating");
      useOverlayRegistration({
        keys: ["Escape"],
        active: true,
        layer: floatingLayer,
        onKeyDown: (event) => {
          if (event.key !== "Escape") return false;
          event.preventDefault();
          event.stopPropagation();
          closeMenu();
          return true;
        },
      });
      return null;
    }

    lightboxChild = <FakeFloatingMenu />;
    render(<AttachmentLightbox source={attachmentSource} onClose={closeLightbox} />);

    act(() => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(closeMenu).toHaveBeenCalledTimes(1);
    expect(closeLightbox).not.toHaveBeenCalled();
  });

  it("claims Android Back and closes while the lightbox is open", () => {
    platformState.OS = "android";
    const onClose = vi.fn();

    render(<AttachmentLightbox source={attachmentSource} onClose={onClose} />);

    expect(backListeners).toHaveLength(1);
    expect(pressAndroidBack()).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not swallow Android Back when closed or after closing/unmounting", () => {
    platformState.OS = "android";
    const onClose = vi.fn();

    render(<AttachmentLightbox source={null} onClose={onClose} />);
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);

    render(<AttachmentLightbox source={attachmentSource} onClose={onClose} />);
    expect(backListeners).toHaveLength(1);

    render(<AttachmentLightbox source={null} onClose={onClose} />);
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    render(<AttachmentLightbox source={attachmentSource} onClose={onClose} />);
    expect(backListeners).toHaveLength(1);

    act(() => {
      root?.unmount();
    });
    root = null;
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);
  });
});
