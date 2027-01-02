import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { platformState, backListeners, addEventListenerMock } = vi.hoisted(() => {
  const listeners: (() => boolean)[] = [];
  return {
    platformState: { OS: "android" as "android" | "ios" | "web" },
    backListeners: listeners,
    addEventListenerMock: vi.fn((eventName: string, handler: () => boolean) => {
      if (eventName === "hardwareBackPress") {
        listeners.push(handler);
      }
      return {
        remove: () => {
          const index = listeners.indexOf(handler);
          if (index !== -1) listeners.splice(index, 1);
        },
      };
    }),
  };
});

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  const Modal = ({ visible = true, children }: { visible?: boolean; children?: React.ReactNode }) =>
    visible ? React.createElement("div", { "data-testid": "native-modal" }, children) : null;
  return {
    ...actual,
    Modal,
    Platform: platformState,
    BackHandler: {
      addEventListener: addEventListenerMock,
    },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});

vi.mock("react-native-gesture-handler", () => ({
  GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", { "data-testid": "gesture-handler-root" }, children),
}));

vi.mock("@/constants/platform", () => ({
  isNative: true,
}));

import { Modal } from "./modal";

function pressAndroidBack(): boolean {
  for (let i = backListeners.length - 1; i >= 0; i -= 1) {
    if (backListeners[i]?.()) {
      return true;
    }
  }
  return false;
}

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  platformState.OS = "android";
  backListeners.length = 0;
  addEventListenerMock.mockClear();

  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Node", dom.window.Node);

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container = null;
  backListeners.length = 0;
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement) {
  act(() => {
    root?.render(element);
  });
}

describe("Modal Android hardware Back fallback", () => {
  it("claims Android Back and calls onRequestClose while visible", () => {
    const onRequestClose = vi.fn();

    render(
      <Modal visible onRequestClose={onRequestClose}>
        <span>content</span>
      </Modal>,
    );

    expect(backListeners).toHaveLength(1);
    expect(pressAndroidBack()).toBe(true);
    expect(onRequestClose).toHaveBeenCalledTimes(1);
  });

  it("does not swallow Android Back when hidden or without onRequestClose", () => {
    const onRequestClose = vi.fn();

    render(
      <Modal visible={false} onRequestClose={onRequestClose}>
        <span>hidden</span>
      </Modal>,
    );
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);
    expect(onRequestClose).not.toHaveBeenCalled();

    render(
      <Modal visible>
        <span>non-dismissible</span>
      </Modal>,
    );
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);
  });

  it("releases Android Back when closed and when unmounted while open", () => {
    const onRequestClose = vi.fn();

    render(
      <Modal visible onRequestClose={onRequestClose}>
        <span>content</span>
      </Modal>,
    );
    expect(backListeners).toHaveLength(1);

    render(
      <Modal visible={false} onRequestClose={onRequestClose}>
        <span>content</span>
      </Modal>,
    );
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);
    expect(onRequestClose).not.toHaveBeenCalled();

    render(
      <Modal visible onRequestClose={onRequestClose}>
        <span>content</span>
      </Modal>,
    );
    expect(backListeners).toHaveLength(1);

    act(() => {
      root?.unmount();
    });
    root = null;
    expect(backListeners).toHaveLength(0);
    expect(pressAndroidBack()).toBe(false);
  });

  it("keeps LIFO order across parent re-renders and invokes the latest onRequestClose", () => {
    const firstOuterClose = vi.fn();
    const secondOuterClose = vi.fn();
    const innerClose = vi.fn();

    render(
      <>
        <Modal visible onRequestClose={firstOuterClose}>
          <span>outer</span>
        </Modal>
        <Modal visible onRequestClose={innerClose}>
          <span>inner</span>
        </Modal>
      </>,
    );

    // Re-render outer modal with a new callback reference; inner must remain topmost.
    render(
      <>
        <Modal visible onRequestClose={secondOuterClose}>
          <span>outer</span>
        </Modal>
        <Modal visible onRequestClose={innerClose}>
          <span>inner</span>
        </Modal>
      </>,
    );

    expect(addEventListenerMock).toHaveBeenCalledTimes(2);
    expect(pressAndroidBack()).toBe(true);
    expect(innerClose).toHaveBeenCalledTimes(1);
    expect(firstOuterClose).not.toHaveBeenCalled();
    expect(secondOuterClose).not.toHaveBeenCalled();

    // Closing the inner modal exposes the outer modal, which invokes its latest callback.
    render(
      <Modal visible onRequestClose={secondOuterClose}>
        <span>outer</span>
      </Modal>,
    );
    expect(pressAndroidBack()).toBe(true);
    expect(secondOuterClose).toHaveBeenCalledTimes(1);
    expect(firstOuterClose).not.toHaveBeenCalled();
  });

  it("does not subscribe to BackHandler off Android", () => {
    platformState.OS = "ios";
    render(
      <Modal visible onRequestClose={vi.fn()}>
        <span>ios</span>
      </Modal>,
    );

    platformState.OS = "web";
    render(
      <Modal visible onRequestClose={vi.fn()}>
        <span>web</span>
      </Modal>,
    );

    expect(addEventListenerMock).not.toHaveBeenCalled();
  });
});
