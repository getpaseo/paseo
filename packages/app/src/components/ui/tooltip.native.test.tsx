import React, { act, forwardRef, useCallback } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Text } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

vi.mock("@/constants/platform", () => ({
  isWeb: false,
  isNative: true,
}));

vi.mock("@/constants/layout", () => ({
  useIsCompactFormFactor: () => false,
}));

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/components/ui/floating-panel-portal", () => ({
  useFloatingPanelPortalHostName: () => "test-host",
  measureFloatingPanelPortalHost: async () => ({ x: 0, y: 0, width: 800, height: 600 }),
}));

vi.mock("react-native-reanimated", () => ({
  default: {
    View: "div",
  },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
}));

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (styles: unknown) => styles,
  },
}));

const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

type PointerHandler = (event: unknown) => void;
type HoverHandler = (event: unknown) => void;

interface NativeTriggerHandle {
  pointerEnter: () => void;
  pointerLeave: () => void;
}

function attachNativeMeasure(el: HTMLButtonElement | null): void {
  if (!el) return;
  Object.assign(el, {
    measureInWindow: (cb: (x: number, y: number, w: number, h: number) => void) => {
      cb(10, 20, 40, 24);
    },
  });
}

function useNativeRef(ref: React.ForwardedRef<HTMLButtonElement>) {
  return useCallback(
    (node: HTMLButtonElement | null) => {
      attachNativeMeasure(node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref],
  );
}

// Mirrors GPUI View/Text: dispatches W3C pointer events and ignores Pressable's onHoverIn/Out.
function createPointerOnlyTrigger(name: string) {
  let latest: { onPointerEnter?: PointerHandler; onPointerLeave?: PointerHandler } = {};
  const Component = forwardRef<
    HTMLButtonElement,
    {
      onPointerEnter?: PointerHandler;
      onPointerLeave?: PointerHandler;
      children?: React.ReactNode;
    }
  >(function PointerOnlyTrigger(props, ref) {
    latest = {
      onPointerEnter: props.onPointerEnter,
      onPointerLeave: props.onPointerLeave,
    };
    const setRef = useNativeRef(ref);
    return (
      <button type="button" data-testid={name} ref={setRef}>
        {props.children}
      </button>
    );
  });
  const handle: NativeTriggerHandle = {
    pointerEnter: () => {
      act(() => {
        latest.onPointerEnter?.({ nativeEvent: { clientX: 12, clientY: 22 } });
      });
    },
    pointerLeave: () => {
      act(() => {
        latest.onPointerLeave?.({ nativeEvent: { clientX: 0, clientY: 0 } });
      });
    },
  };
  return { Component, handle };
}

// Mirrors rn-gpui's Pressable.desktop.js: a single pointer enter/leave calls
// onPointerEnter/Leave AND onHoverIn/Out.
function createDesktopPressableTrigger(name: string) {
  let latest: {
    onPointerEnter?: PointerHandler;
    onPointerLeave?: PointerHandler;
    onHoverIn?: HoverHandler;
    onHoverOut?: HoverHandler;
  } = {};
  const Component = forwardRef<
    HTMLButtonElement,
    {
      onPointerEnter?: PointerHandler;
      onPointerLeave?: PointerHandler;
      onHoverIn?: HoverHandler;
      onHoverOut?: HoverHandler;
      children?: React.ReactNode;
    }
  >(function DesktopPressableTrigger(props, ref) {
    latest = {
      onPointerEnter: props.onPointerEnter,
      onPointerLeave: props.onPointerLeave,
      onHoverIn: props.onHoverIn,
      onHoverOut: props.onHoverOut,
    };
    const setRef = useNativeRef(ref);
    return (
      <button type="button" data-testid={name} ref={setRef}>
        {props.children}
      </button>
    );
  });
  const handle: NativeTriggerHandle = {
    pointerEnter: () => {
      const event = { nativeEvent: { clientX: 12, clientY: 22 } };
      act(() => {
        latest.onPointerEnter?.(event);
        latest.onHoverIn?.(event);
      });
    },
    pointerLeave: () => {
      const event = { nativeEvent: { clientX: 0, clientY: 0 } };
      act(() => {
        latest.onPointerLeave?.(event);
        latest.onHoverOut?.(event);
      });
    },
  };
  return { Component, handle };
}

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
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
});

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

function renderTooltip(node: React.ReactElement): void {
  act(() => {
    root?.render(
      <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>{node}</PointerCapabilitiesProvider>,
    );
  });
}

describe("TooltipTrigger on native desktop (GPUI)", () => {
  it("opens and closes on pointer enter/leave when asChild wraps a non-Pressable View/Text", () => {
    const viewLike = createPointerOnlyTrigger("view-trigger");
    const onOpenChange = vi.fn();

    renderTooltip(
      <Tooltip delayDuration={0} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild>
          <viewLike.Component>
            <Text>Help</Text>
          </viewLike.Component>
        </TooltipTrigger>
        <TooltipContent testID="tip">
          <Text>Help tooltip</Text>
        </TooltipContent>
      </Tooltip>,
    );

    viewLike.handle.pointerEnter();
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    viewLike.handle.pointerLeave();
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("fires each callback once when asChild wraps a desktop Pressable that emits both pointer and hover events", () => {
    const pressable = createDesktopPressableTrigger("pressable-trigger");
    const onOpenChange = vi.fn();
    const triggerHoverIn = vi.fn();
    const triggerHoverOut = vi.fn();
    const childHoverIn = vi.fn();
    const childHoverOut = vi.fn();
    const childPointerEnter = vi.fn();
    const childPointerLeave = vi.fn();

    renderTooltip(
      <Tooltip delayDuration={0} onOpenChange={onOpenChange}>
        <TooltipTrigger asChild onHoverIn={triggerHoverIn} onHoverOut={triggerHoverOut}>
          <pressable.Component
            onHoverIn={childHoverIn}
            onHoverOut={childHoverOut}
            onPointerEnter={childPointerEnter}
            onPointerLeave={childPointerLeave}
          >
            <Text>Settings</Text>
          </pressable.Component>
        </TooltipTrigger>
        <TooltipContent testID="tip">
          <Text>Settings tooltip</Text>
        </TooltipContent>
      </Tooltip>,
    );

    pressable.handle.pointerEnter();
    expect(childPointerEnter).toHaveBeenCalledTimes(1);
    expect(childHoverIn).toHaveBeenCalledTimes(1);
    expect(triggerHoverIn).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);

    pressable.handle.pointerLeave();
    expect(childPointerLeave).toHaveBeenCalledTimes(1);
    expect(childHoverOut).toHaveBeenCalledTimes(1);
    expect(triggerHoverOut).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});
