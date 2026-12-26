import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { Pressable, Text, View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createNativePointerCapabilitiesSource,
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

vi.mock("@/constants/platform", () => ({
  isWeb: true,
  isNative: false,
}));

vi.mock("@/constants/layout", () => ({
  useIsCompactFormFactor: () => false,
}));

vi.mock("@gorhom/portal", () => ({
  Portal: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@gorhom/bottom-sheet", () => ({
  useBottomSheetModalInternal: () => null,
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
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback;
      }
      observe() {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
      disconnect() {}
    },
  );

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

function renderTrigger({
  childDisabled,
  onPress,
}: {
  childDisabled: boolean;
  onPress: () => void;
}): void {
  act(() => {
    root?.render(
      <Tooltip>
        <TooltipTrigger asChild>
          <Pressable disabled={childDisabled} onPress={onPress} testID="trigger">
            <Text>Send</Text>
          </Pressable>
        </TooltipTrigger>
      </Tooltip>,
    );
  });
}

function pressTrigger(): void {
  const trigger = container?.querySelector('[data-testid="trigger"]');
  expect(trigger).not.toBeNull();

  act(() => {
    trigger?.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
}

describe("TooltipTrigger", () => {
  it("keeps an asChild trigger disabled when the child is disabled", () => {
    const onPress = vi.fn();

    renderTrigger({ childDisabled: true, onPress });
    pressTrigger();

    expect(onPress).not.toHaveBeenCalled();
  });

  it("keeps an asChild trigger interactive when the child is not disabled", () => {
    const onPress = vi.fn();

    renderTrigger({ childDisabled: false, onPress });
    pressTrigger();

    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

const TOUCH_POINTER_SOURCE = createNativePointerCapabilitiesSource();
const FINE_POINTER_SNAPSHOT = { finePointer: true, touchScreen: false };
const FINE_POINTER_SOURCE: PointerCapabilitiesSource = {
  getSnapshot: () => FINE_POINTER_SNAPSHOT,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => false,
};

function renderWithPointer(source: PointerCapabilitiesSource, node: React.ReactElement): void {
  act(() => {
    root?.render(<PointerCapabilitiesProvider value={source}>{node}</PointerCapabilitiesProvider>);
  });
}

function createContentProbe() {
  let mounts = 0;
  function Probe() {
    React.useEffect(() => {
      mounts += 1;
    }, []);
    return <Text>Hint</Text>;
  }
  return {
    node: <Probe />,
    getMounts: () => mounts,
  };
}

function createRefSpy() {
  let receivedRef: unknown = "unset";
  function Spy(props: {
    ref?: React.Ref<HTMLElement>;
    disabled?: boolean;
    onPress?: () => void;
    onMouseEnter?: React.MouseEventHandler<HTMLElement>;
    onPointerEnter?: React.PointerEventHandler<HTMLElement>;
    testID?: string;
    children?: React.ReactNode;
  }) {
    receivedRef = props.ref;
    return (
      <button
        type="button"
        ref={props.ref as React.Ref<HTMLButtonElement>}
        disabled={props.disabled}
        data-testid={props.testID}
        onClick={props.onPress}
        onMouseEnter={props.onMouseEnter}
        onPointerEnter={props.onPointerEnter}
      >
        {props.children}
      </button>
    );
  }
  return {
    Spy,
    hasInjectedRef: () => typeof receivedRef === "function",
  };
}

describe("Tooltip touch short-circuit", () => {
  it("skips TooltipTrigger ref injection and TooltipContent mounting when enabledOnMobile is false on touch", () => {
    const onPress = vi.fn();
    const onOpenChange = vi.fn();
    const content = createContentProbe();
    const triggerSpy = createRefSpy();

    renderWithPointer(
      TOUCH_POINTER_SOURCE,
      <Tooltip defaultOpen onOpenChange={onOpenChange} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <triggerSpy.Spy onPress={onPress} testID="trigger">
            <Text>Send</Text>
          </triggerSpy.Spy>
        </TooltipTrigger>
        <TooltipContent>{content.node}</TooltipContent>
      </Tooltip>,
    );

    expect(triggerSpy.hasInjectedRef()).toBe(false);
    expect(content.getMounts()).toBe(0);
    pressTrigger();
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(content.getMounts()).toBe(0);
  });

  it("preserves disabled on asChild TooltipTrigger when short-circuiting on touch", () => {
    const onPress = vi.fn();
    const content = createContentProbe();

    renderWithPointer(
      TOUCH_POINTER_SOURCE,
      <Tooltip enabledOnMobile={false}>
        <TooltipTrigger asChild disabled>
          <Pressable onPress={onPress} testID="trigger">
            <Text>Send</Text>
          </Pressable>
        </TooltipTrigger>
        <TooltipContent>{content.node}</TooltipContent>
      </Tooltip>,
    );

    expect(content.getMounts()).toBe(0);
    pressTrigger();
    expect(onPress).not.toHaveBeenCalled();
  });

  it("maps onHoverIn to web pointer/mouse enter events when short-circuiting on touch", () => {
    const onHoverIn = vi.fn();

    renderWithPointer(
      TOUCH_POINTER_SOURCE,
      <Tooltip enabledOnMobile={false}>
        <TooltipTrigger asChild onHoverIn={onHoverIn}>
          <Pressable testID="trigger">
            <Text>Link</Text>
          </Pressable>
        </TooltipTrigger>
        <TooltipContent>
          <Text>Preview</Text>
        </TooltipContent>
      </Tooltip>,
    );

    const trigger = container?.querySelector('[data-testid="trigger"]');
    expect(trigger).not.toBeNull();
    act(() => {
      trigger?.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(onHoverIn).toHaveBeenCalledTimes(1);
  });

  it("preserves non-asChild TooltipTrigger press behavior while skipping TooltipContent on touch", () => {
    const onPress = vi.fn();
    const content = createContentProbe();

    renderWithPointer(
      TOUCH_POINTER_SOURCE,
      <Tooltip enabledOnMobile={false}>
        <TooltipTrigger onPress={onPress} testID="trigger">
          <Text>Send</Text>
        </TooltipTrigger>
        <TooltipContent>{content.node}</TooltipContent>
      </Tooltip>,
    );

    expect(content.getMounts()).toBe(0);
    pressTrigger();
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(content.getMounts()).toBe(0);
  });

  it("keeps context available to nested triggers wrapped in opaque views on touch", () => {
    const onPress = vi.fn();
    const content = createContentProbe();

    renderWithPointer(
      TOUCH_POINTER_SOURCE,
      <Tooltip enabledOnMobile={false}>
        <View>
          <TooltipTrigger asChild>
            <Pressable onPress={onPress} testID="trigger">
              <Text>Send</Text>
            </Pressable>
          </TooltipTrigger>
          <TooltipContent>{content.node}</TooltipContent>
        </View>
      </Tooltip>,
    );

    expect(content.getMounts()).toBe(0);
    pressTrigger();
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(content.getMounts()).toBe(0);
  });

  it("opens and mounts TooltipContent on press when enabledOnMobile is true on touch", () => {
    const content = createContentProbe();
    const triggerSpy = createRefSpy();

    renderWithPointer(
      TOUCH_POINTER_SOURCE,
      <Tooltip enabledOnMobile>
        <TooltipTrigger asChild>
          <triggerSpy.Spy testID="trigger">
            <Text>Send</Text>
          </triggerSpy.Spy>
        </TooltipTrigger>
        <TooltipContent>{content.node}</TooltipContent>
      </Tooltip>,
    );

    expect(triggerSpy.hasInjectedRef()).toBe(true);
    expect(content.getMounts()).toBe(0);
    pressTrigger();
    expect(content.getMounts()).toBe(1);
  });

  it("opens and mounts TooltipContent on hover for a fine pointer even when enabledOnMobile is false", () => {
    const content = createContentProbe();
    const triggerSpy = createRefSpy();

    renderWithPointer(
      FINE_POINTER_SOURCE,
      <Tooltip enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <triggerSpy.Spy testID="trigger">
            <Text>Send</Text>
          </triggerSpy.Spy>
        </TooltipTrigger>
        <TooltipContent>{content.node}</TooltipContent>
      </Tooltip>,
    );

    expect(triggerSpy.hasInjectedRef()).toBe(true);
    expect(content.getMounts()).toBe(0);
    const trigger = container?.querySelector('[data-testid="trigger"]');
    expect(trigger).not.toBeNull();
    act(() => {
      trigger?.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
    });
    expect(content.getMounts()).toBe(1);
  });
});
